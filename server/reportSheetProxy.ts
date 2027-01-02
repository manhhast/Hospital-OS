import type { Express, Request, Response } from "express";
import {
  detectMonthInSheetCsv,
  detectYearInSheetCsv,
  fetchSingleSheetTabDetailed,
  getCandidateTabNames,
  normalizeTabMatchKey,
  parseCsvTextToItems,
  resolveSpreadsheetId,
  type SheetTabFetchResult,
} from "../src/utils/caseReportParser";
import { isValidSpreadsheetId } from "../src/utils/safeUrl";
import { requireAppAuth } from "./postgresSync";

export interface GoogleSheetTabEntry {
  name: string;
  gid: string;
}

export interface AuthoritativeSheetTabFetchResult extends SheetTabFetchResult {
  matchedTabName?: string;
  availableTabs?: string[];
  source?: "export_csv_gid" | "gviz_fallback";
}

const TAB_CACHE_TTL_MS = 5 * 60 * 1000;
const tabListCache = new Map<string, { tabs: GoogleSheetTabEntry[]; fetchedAtMs: number }>();

function decodeJsStringLiteral(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
}

/**
 * Extracts exact { name, gid } tab descriptors from Google Sheets /htmlview HTML.
 * Works on any Viewer-only shared spreadsheet without OAuth or API keys.
 */
export function parseHtmlViewTabs(html: string): GoogleSheetTabEntry[] {
  const tabs: GoogleSheetTabEntry[] = [];
  const seen = new Set<string>();
  const raw = String(html || "");

  // Format 1: items.push({name: "Tháng 1", pageUrl: "...#gid=123456", gid: "123456", ...})
  const pushRe = /items\.push\(\{([\s\S]*?)\}\);/g;
  let match: RegExpExecArray | null;
  while ((match = pushRe.exec(raw)) !== null) {
    const body = match[1];
    const nameMatch = body.match(/name:\s*"((?:\\.|[^"\\])*)"/);
    if (!nameMatch) continue;
    const name = decodeJsStringLiteral(nameMatch[1]);
    if (!name) continue;

    let gid = "";
    const gidMatch = body.match(/gid:\s*"?(\d+)"?/);
    if (gidMatch && gidMatch[1]) {
      gid = gidMatch[1];
    } else {
      const urlGidMatch = body.match(/[?&#]gid=(\d+)/);
      if (urlGidMatch && urlGidMatch[1]) {
        gid = urlGidMatch[1];
      }
    }

    const dedupeKey = `${normalizeTabMatchKey(name)}::${gid}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      tabs.push({ name, gid });
    }
  }

  return tabs;
}

/**
 * Matches a requested report month key (e.g. "Tháng 1") against actual sheet tab names
 * using exact/candidate matching with NFC & whitespace normalization.
 * Never confuses "Tháng 1" with "Tháng 10", "Tháng 11", or "Tháng 12".
 */
export function matchReportMonthTab(
  monthKey: string,
  targetYear: number,
  tabs: GoogleSheetTabEntry[]
): GoogleSheetTabEntry | null {
  if (!tabs || tabs.length === 0) return null;
  const candidates = getCandidateTabNames(monthKey, targetYear).map((c) =>
    normalizeTabMatchKey(c)
  );
  const candidateSet = new Set(candidates);

  // Pass 1: exact normalized match against priority candidate list
  for (const cand of candidates) {
    const found = tabs.find((t) => normalizeTabMatchKey(t.name) === cand);
    if (found) return found;
  }

  // Pass 2: strip optional trailing year / spaces / punctuation (e.g. "Tháng 1 (2027)")
  const mNumMatch = String(monthKey || "").match(/(\d{1,2})/);
  const mNum = mNumMatch ? parseInt(mNumMatch[1], 10) : 0;
  if (mNum >= 1 && mNum <= 12) {
    const monthRe = new RegExp(`^(?:tháng|thang)\\s*0?${mNum}(?:\\D|$)`, "i");
    const shortRe = new RegExp(`^t0?${mNum}(?:\\D|$)`, "i");
    for (const t of tabs) {
      const norm = normalizeTabMatchKey(t.name);
      if (candidateSet.has(norm)) return t;
      if (monthRe.test(norm)) {
        // Guard against "tháng 1" matching "tháng 12" (already guarded by \D|$) and wrong year suffix
        const embeddedYear = norm.match(/\b((?:19|20|21)\d{2})\b/);
        if (!embeddedYear || parseInt(embeddedYear[1], 10) === targetYear) {
          return t;
        }
      }
      if (shortRe.test(norm)) {
        const embeddedYear = norm.match(/\b((?:19|20|21)\d{2})\b/);
        if (!embeddedYear || parseInt(embeddedYear[1], 10) === targetYear) {
          return t;
        }
      }
    }
  }

  return null;
}

async function fetchSpreadsheetTabs(
  spreadsheetId: string,
  forceRefresh = false
): Promise<GoogleSheetTabEntry[]> {
  const now = Date.now();
  const cached = tabListCache.get(spreadsheetId);
  if (!forceRefresh && cached && now - cached.fetchedAtMs < TAB_CACHE_TTL_MS) {
    return cached.tabs;
  }

  try {
    const htmlUrl = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/htmlview`;
    const res = await fetch(htmlUrl, {
      method: "GET",
      signal: AbortSignal.timeout(8000),
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "User-Agent": "Mozilla/5.0 (compatible; HospitalOS-Sync/1.0)",
      },
    });
    if (!res.ok) return cached?.tabs || [];
    const html = await res.text();
    if (!html || html.includes("ServiceLogin") || html.includes("accounts.google.com/v3/signin")) {
      return [];
    }
    const parsed = parseHtmlViewTabs(html);
    if (parsed.length > 0) {
      tabListCache.set(spreadsheetId, { tabs: parsed, fetchedAtMs: now });
      return parsed;
    }
  } catch {
    // Non-fatal: caller will fall back to gviz
  }
  return cached?.tabs || [];
}

async function fetchExportCsvByGid(
  spreadsheetId: string,
  gid: string,
  timeoutMs = 12000
): Promise<string | null> {
  if (!isValidSpreadsheetId(spreadsheetId) || !/^\d+$/.test(gid)) {
    return null;
  }
  const exportUrl = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(
    spreadsheetId
  )}/export?format=csv&gid=${encodeURIComponent(gid)}`;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(exportUrl, {
        method: "GET",
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Accept: "text/csv,text/plain,*/*",
          "User-Agent": "Mozilla/5.0 (compatible; HospitalOS-Sync/1.0)",
        },
      });
      if (res.status === 429 || res.status >= 500) {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        return null;
      }
      if (!res.ok) return null;
      const csvText = await res.text();
      if (
        !csvText ||
        csvText.includes("<!DOCTYPE html>") ||
        csvText.includes("<html")
      ) {
        return null;
      }
      return csvText;
    } catch {
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      return null;
    }
  }
  return null;
}

/**
 * Authoritative server-side Google Sheet report tab fetcher:
 * 1) Discovers real tab names & gids via /htmlview (bypasses gviz probe guessing)
 * 2) Fetches raw unmodified CSV via /export?format=csv&gid=... (bypasses gviz vertical header concatenation)
 * 3) Strictly blocks wrong-year spreadsheets using detectYearInSheetCsv
 * 4) Falls back to gviz detailed fetcher if /htmlview or /export is unavailable
 */
export async function fetchReportSheetTabAuthoritative(
  urlOrId: string,
  monthKey: string,
  targetYear: number
): Promise<AuthoritativeSheetTabFetchResult> {
  const spreadsheetId = resolveSpreadsheetId(urlOrId);
  if (!spreadsheetId) {
    return {
      items: null,
      reason: "invalid_url",
      message: `Chưa có liên kết hoặc ID Google Sheet hợp lệ cho Năm ${targetYear}.`,
    };
  }

  let tabs = await fetchSpreadsheetTabs(spreadsheetId, false);
  let matchedTab = matchReportMonthTab(monthKey, targetYear, tabs);

  // If not found in cached tab list, force refresh once in case user just created/renamed tab
  if (tabs.length > 0 && !matchedTab) {
    tabs = await fetchSpreadsheetTabs(spreadsheetId, true);
    matchedTab = matchReportMonthTab(monthKey, targetYear, tabs);
  }

  if (matchedTab && /^\d+$/.test(matchedTab.gid)) {
    const csvText = await fetchExportCsvByGid(spreadsheetId, matchedTab.gid, 14000);
    if (csvText) {
      const detectedYear = detectYearInSheetCsv(csvText);
      const detectedMonth = detectMonthInSheetCsv(csvText);

      if (detectedYear !== null && detectedYear !== targetYear) {
        return {
          items: null,
          reason: "year_mismatch",
          detectedYear,
          detectedMonth,
          matchedTabName: matchedTab.name,
          availableTabs: tabs.map((t) => t.name),
          source: "export_csv_gid",
          message: `Liên kết Google Sheet đang trỏ tới file Năm ${detectedYear}, không phải Năm ${targetYear}. Vui lòng cập nhật liên kết Google Sheet Năm ${targetYear}.`,
        };
      }

      const items = parseCsvTextToItems(csvText);
      if (items.length > 0) {
        return {
          items,
          detectedYear: detectedYear ?? targetYear,
          detectedMonth,
          matchedTabName: matchedTab.name,
          availableTabs: tabs.map((t) => t.name),
          source: "export_csv_gid",
        };
      }

      return {
        items: null,
        reason: "tab_not_found",
        detectedYear,
        detectedMonth,
        matchedTabName: matchedTab.name,
        availableTabs: tabs.map((t) => t.name),
        source: "export_csv_gid",
        message: `Đã mở tab "${matchedTab.name}" trong Google Sheet Năm ${targetYear} nhưng chưa đọc được dòng dịch vụ hợp lệ.`,
      };
    }
  }

  // If /htmlview succeeded and confirmed the tab genuinely doesn't exist, report exact available tabs!
  if (tabs.length > 0 && !matchedTab) {
    return {
      items: null,
      reason: "tab_not_found",
      availableTabs: tabs.map((t) => t.name),
      message: `Không tìm thấy tab "${monthKey}" trong Google Sheet Năm ${targetYear} (các tab hiện có: ${tabs
        .slice(0, 12)
        .map((t) => t.name)
        .join(", ")}).`,
    };
  }

  // Fallback to gviz detailed fetcher (now with headers=0 vertical-header verification)
  const fallbackRes = await fetchSingleSheetTabDetailed(
    spreadsheetId,
    matchedTab?.name || monthKey,
    undefined,
    targetYear
  );
  return {
    ...fallbackRes,
    matchedTabName: matchedTab?.name,
    availableTabs: tabs.length > 0 ? tabs.map((t) => t.name) : undefined,
    source: "gviz_fallback",
  };
}

export function registerReportSheetProxyRoutes(app: Express): void {
  app.get("/api/reports/sheet-tab", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const rawUrlOrId = String(req.query.spreadsheetId || req.query.url || "").trim();
      const monthKey = String(req.query.monthKey || "").trim();
      const targetYear = parseInt(String(req.query.year || ""), 10);

      if (!rawUrlOrId || !resolveSpreadsheetId(rawUrlOrId)) {
        return res.status(400).json({
          success: false,
          reason: "invalid_url",
          message: "ID hoặc đường dẫn Google Sheet không hợp lệ.",
        });
      }
      if (!monthKey) {
        return res.status(400).json({
          success: false,
          reason: "tab_not_found",
          message: "Thiếu tên tháng cần đồng bộ.",
        });
      }
      const safeYear =
        Number.isInteger(targetYear) && targetYear >= 2000 && targetYear <= 2100
          ? targetYear
          : new Date().getFullYear();

      const result = await fetchReportSheetTabAuthoritative(rawUrlOrId, monthKey, safeYear);
      if (result.items && result.items.length > 0) {
        return res.json({
          success: true,
          data: {
            items: result.items,
            detectedYear: result.detectedYear,
            detectedMonth: result.detectedMonth,
            matchedTabName: result.matchedTabName,
            availableTabs: result.availableTabs,
            source: result.source,
          },
        });
      }

      return res.json({
        success: false,
        reason: result.reason || "unreachable",
        detectedYear: result.detectedYear ?? null,
        detectedMonth: result.detectedMonth ?? null,
        matchedTabName: result.matchedTabName,
        availableTabs: result.availableTabs,
        message: result.message || `Không đọc được tab "${monthKey}" trong Google Sheet Năm ${safeYear}.`,
      });
    } catch (err: any) {
      return res.status(502).json({
        success: false,
        reason: "unreachable",
        message: `Lỗi kết nối Google Sheet: ${err?.message || String(err)}`,
      });
    }
  });
}
