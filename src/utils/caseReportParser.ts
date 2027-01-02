import type { ArchivedCaseReportItem } from '../services/reportArchiveService';
import { parseCsvRows } from './csvParser';
import { isValidSpreadsheetId } from './safeUrl';

export function getMonthNumber(monthStr: string): number {
  const match = String(monthStr || '').match(/(\d{1,2})/);
  const num = match ? parseInt(match[1], 10) : 0;
  return num >= 1 && num <= 12 ? num : 1;
}

export function getDaysInMonth(monthStr: string, year: number): number {
  const mNum = getMonthNumber(monthStr);
  if (mNum === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return isLeap ? 29 : 28;
  }
  if (mNum === 4 || mNum === 6 || mNum === 9 || mNum === 11) {
    return 30;
  }
  return 31;
}

export function resolveSpreadsheetId(urlOrId?: string): string | null {
  const raw = String(urlOrId || '').trim();
  if (!raw) return null;
  const urlMatch = raw.match(/\/d\/([a-zA-Z0-9-_]+)/);
  if (urlMatch && urlMatch[1] && isValidSpreadsheetId(urlMatch[1])) return urlMatch[1];
  if (isValidSpreadsheetId(raw)) return raw;
  return null;
}

export function isValidServiceName(rawName: string): boolean {
  if (!rawName || typeof rawName !== 'string') return false;
  const clean = rawName.trim();
  if (clean.length < 2) return false;
  if (/^\d+$/.test(clean)) return false;
  if (!/[\p{L}]/u.test(clean)) return false;
  const u = clean.toUpperCase();
  if (
    u.startsWith('THÁNG') ||
    u.startsWith('THANG') ||
    u.startsWith('TÊN KỸ') ||
    u.startsWith('TÊN DỊCH') ||
    u.startsWith('KỸ THUẬT') ||
    u === 'DỊCH VỤ' ||
    u === 'DỊCH VỤ KỸ THUẬT' ||
    u === 'DỊCH VỤ CLS' ||
    u.startsWith('STT') ||
    u.startsWith('TỔNG') ||
    u.startsWith('CỘNG') ||
    u.startsWith('BÁO CÁO') ||
    u.startsWith('GHI CHÚ') ||
    u.startsWith('NGÀY')
  ) {
    return false;
  }
  if (
    u === 'BH' ||
    u === 'ND' ||
    u === 'TỔNG CỘNG' ||
    u === 'BÁO CÁO TỔNG HỢP' ||
    u === 'MÃ DỊCH VỤ' ||
    u === 'LOẠI'
  ) {
    return false;
  }
  return true;
}

export function getCandidateTabNames(monthKey: string, year: number): string[] {
  const mNum = getMonthNumber(monthKey);
  const pad2 = String(mNum).padStart(2, '0');
  const rawCandidates = [
    monthKey,
    `Tháng ${mNum}/${year}`,
    `Tháng ${mNum}-${year}`,
    `Tháng ${mNum} ${year}`,
    `Tháng ${mNum} năm ${year}`,
    `T${mNum}`,
    `T${mNum}/${year}`,
    `T${mNum}-${year}`,
    `${mNum}/${year}`,
    `${mNum}-${year}`,
    `Thang ${mNum}`,
    `Thang ${mNum}/${year}`,
    ...(mNum < 10
      ? [
          `Tháng ${pad2}`,
          `Tháng ${pad2}/${year}`,
          `Tháng ${pad2}-${year}`,
          `T${pad2}`,
          `T${pad2}/${year}`,
          `${pad2}/${year}`,
          `${pad2}-${year}`
        ]
      : [])
  ];
  return Array.from(new Set(rawCandidates));
}

function normalizeHeaderSample(csvText: string): string {
  return String(csvText || '')
    .split(/\r?\n/)
    .slice(0, 15)
    .join(' ')
    .normalize('NFC')
    .replace(/[,;"'\t\u00A0\u200B-\u200D\uFEFF]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function detectMonthInSheetCsv(csvText: string): number | null {
  const headerSample = normalizeHeaderSample(csvText);
  if (!headerSample) return null;

  const thangMatch = headerSample.match(
    /(?:^|[\s,(])(?:tháng|thang)\s*0?(\d{1,2})(?=$|[\s,/\-)]|năm|nam)/i
  );
  if (thangMatch) {
    const num = parseInt(thangMatch[1], 10);
    if (num >= 1 && num <= 12) return num;
  }
  const monthYearMatch = headerSample.match(
    /(?:^|[\s,(])0?(\d{1,2})\s*[\/\-]\s*(?:19|20|21)\d{2}(?=$|[\s,)])/
  );
  if (monthYearMatch) {
    const num = parseInt(monthYearMatch[1], 10);
    if (num >= 1 && num <= 12) return num;
  }
  const shortTMatch = headerSample.match(/(?:^|[\s,(])T0?(\d{1,2})(?=$|[\s,/\-)])/);
  if (shortTMatch) {
    const num = parseInt(shortTMatch[1], 10);
    if (num >= 1 && num <= 12) return num;
  }
  return null;
}

export function detectYearInSheetCsv(csvText: string): number | null {
  const headerSample = normalizeHeaderSample(csvText);
  if (!headerSample) return null;

  const namMatch = headerSample.match(
    /(?:^|[\s,(\d])(?:năm|nam)\s*((?:19|20|21)\d{2})(?=$|[\s,/\-)])/i
  );
  if (namMatch) {
    const yr = parseInt(namMatch[1], 10);
    if (yr >= 2000 && yr <= 2100) return yr;
  }
  const monthYearMatch = headerSample.match(
    /(?:tháng|thang)\s*0?\d{1,2}\s*[\/\-]\s*((?:19|20|21)\d{2})(?=$|[\s,)])/i
  );
  if (monthYearMatch) {
    const yr = parseInt(monthYearMatch[1], 10);
    if (yr >= 2000 && yr <= 2100) return yr;
  }
  const slashYearMatch = headerSample.match(
    /(?:^|[\s,(])0?\d{1,2}\s*[\/\-]\s*((?:19|20|21)\d{2})(?=$|[\s,)])/
  );
  if (slashYearMatch) {
    const yr = parseInt(slashYearMatch[1], 10);
    if (yr >= 2000 && yr <= 2100) return yr;
  }
  return null;
}

function normalizeServiceIdentityKey(category: string, name: string): string {
  const cat = String(category || 'Khác')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  const nm = String(name || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return `${cat}__${nm}`;
}

function shortFnvHashHex(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function slugifyAscii(raw: string): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Tạo ID ổn định (deterministic) dựa trên (category, name) để tránh sinh ID ngẫu nhiên
 * khiến PostgreSQL/his_report_services lưu nhiều bản sao của cùng một dịch vụ.
 */
export function buildStableReportServiceId(category: string, name: string): string {
  const identityKey = normalizeServiceIdentityKey(category, name);
  const catSlug = slugifyAscii(category).slice(0, 24) || 'khac';
  const nameSlug = slugifyAscii(name).slice(0, 40) || 'service';
  const hash = shortFnvHashHex(identityKey);
  return `svc__${catSlug}__${nameSlug}__${hash}`;
}

export function parseGoogleSheetRowsToCaseReports(rows: any[][]): ArchivedCaseReportItem[] {
  const items: ArchivedCaseReportItem[] = [];
  let currentCategory = 'Siêu Âm';

  const dayMap: { [day: number]: { bhCol: number; ndCol: number } } = {};
  let foundHeaderRow = false;

  const extractDayNumber = (rawCell: string): number | null => {
    const val = rawCell.trim();
    if (!val) return null;
    const simpleMatch = val.match(/^(?:ngày|ngay|ng|n)?\s*0?(\d{1,2})$/i);
    if (simpleMatch) {
      const d = parseInt(simpleMatch[1], 10);
      if (d >= 1 && d <= 31) return d;
    }
    const dateMatch = val.match(/^0?(\d{1,2})\s*[\/\-]\s*0?\d{1,2}(?:\s*[\/\-]\s*\d{2,4})?$/);
    if (dateMatch) {
      const d = parseInt(dateMatch[1], 10);
      if (d >= 1 && d <= 31) return d;
    }
    return null;
  };

  for (let r = 0; r < Math.min(rows.length, 15); r++) {
    const row = rows[r];
    if (!row) continue;

    const daysInRow: { day: number; col: number }[] = [];
    for (let c = 0; c < row.length; c++) {
      const val = String(row[c] || '').trim();
      const dayNum = extractDayNumber(val);
      if (dayNum !== null) {
        const contextStr = row.slice(Math.max(0, c - 1), c + 2).join(' ').toLowerCase();
        if (
          !contextStr.includes('tổng') &&
          !contextStr.includes('total') &&
          !contextStr.includes('tb') &&
          !contextStr.includes('tháng')
        ) {
          daysInRow.push({ day: dayNum, col: c });
        }
      }
    }

    if (daysInRow.length >= 3) {
      foundHeaderRow = true;
      const subHeaderRow = rows[r + 1] || [];
      for (let idx = 0; idx < daysInRow.length; idx++) {
        const item = daysInRow[idx];
        const nextItem = daysInRow[idx + 1];
        const isSingleColPerDay = nextItem && nextItem.col === item.col + 1;
        const nextSubCell = String(subHeaderRow[item.col + 1] || '').trim().toUpperCase();
        const hasExplicitNdCol =
          !isSingleColPerDay &&
          (nextSubCell === 'ND' || !nextItem || nextItem.col >= item.col + 2);
        dayMap[item.day] = {
          bhCol: item.col,
          ndCol: hasExplicitNdCol ? item.col + 1 : -1
        };
      }
      break;
    }
  }

  if (!foundHeaderRow || Object.keys(dayMap).length === 0) {
    for (let d = 1; d <= 31; d++) {
      dayMap[d] = { bhCol: 2 + (d - 1) * 2, ndCol: 3 + (d - 1) * 2 };
    }
  }

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.length === 0) continue;

    const col0 = String(row[0] || '').trim();
    const col1 = String(row[1] || '').trim();
    const col2 = String(row[2] || '').trim();
    const combinedText = `${col0} ${col1} ${col2}`.toLowerCase();

    if (combinedText.includes('siêu âm') && !combinedText.includes('tổng số')) currentCategory = 'Siêu Âm';
    else if (combinedText.includes('nội soi') && !combinedText.includes('tổng số')) currentCategory = 'Nội Soi';
    else if (
      (combinedText.includes('điện tim') ||
        combinedText.includes('lhn') ||
        combinedText.includes('lưu huyết não')) &&
      !combinedText.includes('tổng số')
    )
      currentCategory = 'Điện tim & LHN';
    else if (combinedText.includes('x quang') && !combinedText.includes('tổng số')) currentCategory = 'X quang';
    else if (combinedText.includes('msct') || combinedText.includes('ct scanner')) currentCategory = 'MSCT';
    else if (combinedText.includes('mri') || combinedText.includes('cộng hưởng từ')) currentCategory = 'MRI';
    else if (combinedText.includes('xét nghiệm') && !combinedText.includes('tổng số')) currentCategory = 'Xét nghiệm';

    const rawName =
      col1 ||
      (col0 && !col0.includes('BÁO CÁO') && !col0.includes('Ngày') && !col0.includes('Tổng số')
        ? col0
        : '');
    const name = rawName.trim();

    if (!isValidServiceName(name)) {
      continue;
    }

    let itemCategory = currentCategory;
    const lowerName = name.toLowerCase();
    if (lowerName.includes('điện tim') || lowerName.includes('lưu huyết não')) {
      itemCategory = 'Điện tim & LHN';
    }

    const dailyData: { [day: number]: { bh: number | string; nd: number | string } } = {};
    const sortedDays = Object.keys(dayMap).map(Number).sort((a, b) => a - b);

    for (const day of sortedDays) {
      const { bhCol, ndCol } = dayMap[day];
      if (bhCol >= row.length && (ndCol < 0 || ndCol >= row.length)) continue;

      const rawBh = bhCol >= 0 && bhCol < row.length ? String(row[bhCol] || '').trim() : '';
      const rawNd = ndCol >= 0 && ndCol < row.length ? String(row[ndCol] || '').trim() : '';

      let bhVal: number | string = 0;
      let ndVal: number | string = 0;

      if (rawBh.toUpperCase() === 'LT') bhVal = 'LT';
      else bhVal = parseInt(rawBh.replace(/[^0-9]/g, ''), 10) || 0;

      if (rawNd.toUpperCase() === 'LT') ndVal = 'LT';
      else ndVal = parseInt(rawNd.replace(/[^0-9]/g, ''), 10) || 0;

      if (bhVal || ndVal) {
        dailyData[day] = { bh: bhVal, nd: ndVal };
      }
    }

    const identityKey = normalizeServiceIdentityKey(itemCategory, name);
    const existingIdx = items.findIndex(
      (it) => normalizeServiceIdentityKey(it.category, it.name) === identityKey
    );
    if (existingIdx >= 0) {
      const target = items[existingIdx];
      const mergedDaily = { ...(target.dailyData || {}) };
      for (const [dKey, val] of Object.entries(dailyData)) {
        const dNum = Number(dKey);
        const cur = mergedDaily[dNum];
        const hasVal =
          val &&
          (String(val.bh).toUpperCase() === 'LT' ||
            String(val.nd).toUpperCase() === 'LT' ||
            Number(val.bh || 0) > 0 ||
            Number(val.nd || 0) > 0);
        if (hasVal || !cur) {
          mergedDaily[dNum] = val;
        }
      }
      target.dailyData = mergedDaily;
      continue;
    }

    items.push({
      id: buildStableReportServiceId(itemCategory, name),
      category: itemCategory,
      name,
      dailyData
    });
  }

  return items;
}

export function normalizeTabMatchKey(raw: string): string {
  return String(raw || '')
    .normalize('NFC')
    .replace(/[\u00A0\u200B-\u200D\uFEFF]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export async function fetchRawTabCsv(
  spreadsheetId: string,
  tabName: string,
  timeoutMs = 10000,
  options?: { headers?: 0 }
): Promise<string | null> {
  const cleanId = String(spreadsheetId || '').trim();
  if (!isValidSpreadsheetId(cleanId)) {
    return null;
  }
  const headersParam = options?.headers === 0 ? '&headers=0' : '';
  const csvUrl = `https://docs.google.com/spreadsheets/d/${cleanId}/gviz/tq?tqx=out:csv${headersParam}&sheet=${encodeURIComponent(tabName)}`;

  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(csvUrl, {
        cache: 'no-store',
        signal: controller.signal
      });
      clearTimeout(timer);

      if (response.status === 429 || response.status >= 500) {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        return null;
      }
      if (!response.ok) return null;

      const csvText = await response.text();
      if (!csvText || csvText.includes('<!DOCTYPE html>')) return null;
      return csvText;
    } catch {
      clearTimeout(timer);
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      return null;
    }
  }
  return null;
}

export function fetchRawTabCsvNoHeader(
  spreadsheetId: string,
  tabName: string,
  timeoutMs = 10000
): Promise<string | null> {
  return fetchRawTabCsv(spreadsheetId, tabName, timeoutMs, { headers: 0 });
}

export function parseCsvTextToItems(csvText: string): ArchivedCaseReportItem[] {
  const rows = parseCsvRows(csvText);
  if (rows && rows.length > 0) {
    return parseGoogleSheetRowsToCaseReports(rows);
  }
  return [];
}

export type SheetTabFetchErrorReason =
  | 'invalid_url'
  | 'year_mismatch'
  | 'tab_not_found'
  | 'unreachable';

export interface SheetTabFetchResult {
  items: ArchivedCaseReportItem[] | null;
  reason?: SheetTabFetchErrorReason;
  detectedYear?: number | null;
  detectedMonth?: number | null;
  message?: string;
}

export async function fetchSingleSheetTabDetailed(
  targetUrl: string,
  targetTab: string,
  probeCsv?: string | null,
  targetYear: number = 2026
): Promise<SheetTabFetchResult> {
  try {
    const spreadsheetId = resolveSpreadsheetId(targetUrl);
    if (!spreadsheetId) {
      return {
        items: null,
        reason: 'invalid_url',
        message: `Chưa có liên kết hoặc ID Google Sheet hợp lệ cho Năm ${targetYear}.`
      };
    }

    const resolvedProbeCsv =
      probeCsv !== undefined
        ? probeCsv
        : await fetchRawTabCsv(spreadsheetId, '__cls_probe_nonexistent__');
    const normalizeCsvForCompare = (raw?: string | null): string =>
      String(raw || '').replace(/\r\n/g, '\n').trim();
    const normalizedProbe = normalizeCsvForCompare(resolvedProbeCsv);
    const probeDetectedMonth = resolvedProbeCsv
      ? detectMonthInSheetCsv(resolvedProbeCsv)
      : null;
    const probeDetectedYear = resolvedProbeCsv
      ? detectYearInSheetCsv(resolvedProbeCsv)
      : null;

    const targetMonthNum = targetTab.startsWith('Tháng') ? getMonthNumber(targetTab) : null;
    const candidates = targetTab.startsWith('Tháng')
      ? getCandidateTabNames(targetTab, targetYear)
      : [targetTab];

    let anyCsvFetched = Boolean(normalizedProbe);
    let mismatchedYearDetected: number | null = null;
    let mismatchedMonthDetected: number | null = null;
    let lastParsedCount = 0;
    let lastDetectedMonth = probeDetectedMonth;
    let lastDetectedYear = probeDetectedYear;
    let checkedNoHeaderProbe = false;
    let noHeaderProbeMonth: number | null = null;
    let noHeaderProbeYear: number | null = null;
    let noHeaderProbeCsv: string | null = null;

    for (const candidateTab of candidates) {
      const csvText = await fetchRawTabCsv(spreadsheetId, candidateTab);
      if (!csvText) continue;
      anyCsvFetched = true;

      const isSameAsProbe =
        normalizedProbe !== '' && normalizeCsvForCompare(csvText) === normalizedProbe;
      let detectedYear = isSameAsProbe ? probeDetectedYear : detectYearInSheetCsv(csvText);
      let detectedMonth = isSameAsProbe ? probeDetectedMonth : detectMonthInSheetCsv(csvText);
      let rawCsvForParse = csvText;

      // Google Sheets gviz auto-header mode merges columns vertically (e.g. Row 3 "Tháng"
      // above Row 5 "10" becomes "Tháng 10 BH", poisoning detectMonthInSheetCsv/detectYearInSheetCsv).
      // Fetch headers=0 once to read the exact un-concatenated Row 3 month & year.
      const needsNoHeaderVerify =
        (isSameAsProbe &&
          targetMonthNum !== null &&
          (detectedMonth !== targetMonthNum || detectedYear === null)) ||
        (!isSameAsProbe && detectedYear === null);

      if (needsNoHeaderVerify) {
        if (isSameAsProbe) {
          if (!checkedNoHeaderProbe) {
            checkedNoHeaderProbe = true;
            noHeaderProbeCsv = await fetchRawTabCsvNoHeader(spreadsheetId, candidateTab);
            if (noHeaderProbeCsv) {
              noHeaderProbeMonth = detectMonthInSheetCsv(noHeaderProbeCsv);
              noHeaderProbeYear = detectYearInSheetCsv(noHeaderProbeCsv);
            }
          }
          if (noHeaderProbeMonth !== null) detectedMonth = noHeaderProbeMonth;
          if (noHeaderProbeYear !== null) detectedYear = noHeaderProbeYear;
          if (noHeaderProbeCsv) {
            const normalParsed = parseCsvTextToItems(csvText);
            if (normalParsed.length === 0) {
              rawCsvForParse = noHeaderProbeCsv;
            }
          }
        } else {
          const noHeaderCsv = await fetchRawTabCsvNoHeader(spreadsheetId, candidateTab);
          if (noHeaderCsv) {
            const nhYear = detectYearInSheetCsv(noHeaderCsv);
            const nhMonth = detectMonthInSheetCsv(noHeaderCsv);
            if (nhYear !== null) detectedYear = nhYear;
            if (nhMonth !== null) detectedMonth = nhMonth;
            if (parseCsvTextToItems(csvText).length === 0) {
              rawCsvForParse = noHeaderCsv;
            }
          }
        }
      }

      lastDetectedMonth = detectedMonth;
      lastDetectedYear = detectedYear;

      // Chặn tuyệt đối việc nạp nhầm dữ liệu năm khác (vd: tab 2026 nạp vào kho 2027)
      if (detectedYear !== null && detectedYear !== targetYear) {
        mismatchedYearDetected = detectedYear;
        mismatchedMonthDetected = detectedMonth;
        continue;
      }

      if (isSameAsProbe && targetMonthNum !== null) {
        if (detectedMonth !== targetMonthNum) {
          continue;
        }
      }

      const parsed = parseCsvTextToItems(rawCsvForParse);
      lastParsedCount = parsed.length;
      if (parsed.length > 0) {
        return {
          items: parsed,
          detectedYear: detectedYear ?? targetYear,
          detectedMonth: detectedMonth ?? targetMonthNum
        };
      }
    }

    if (mismatchedYearDetected !== null) {
      return {
        items: null,
        reason: 'year_mismatch',
        detectedYear: mismatchedYearDetected,
        detectedMonth: mismatchedMonthDetected,
        message: `Liên kết Google Sheet đang trỏ tới file Năm ${mismatchedYearDetected}, không phải Năm ${targetYear}. Vui lòng cập nhật liên kết Google Sheet Năm ${targetYear}.`
      };
    }

    if (lastDetectedYear !== null && lastDetectedYear !== targetYear) {
      return {
        items: null,
        reason: 'year_mismatch',
        detectedYear: lastDetectedYear,
        detectedMonth: lastDetectedMonth,
        message: `Liên kết Google Sheet đang trỏ tới file Năm ${lastDetectedYear}, không phải Năm ${targetYear}. Vui lòng cập nhật liên kết Google Sheet Năm ${targetYear}.`
      };
    }

    if (!anyCsvFetched) {
      return {
        items: null,
        reason: 'unreachable',
        message: `Không truy cập được Google Sheet Năm ${targetYear} (lỗi mạng hoặc chưa mở quyền "Người xem có thể tải xuống").`
      };
    }

    const diagParts: string[] = [];
    if (lastDetectedMonth !== null) diagParts.push(`tháng đọc được: ${lastDetectedMonth}`);
    if (lastDetectedYear !== null) diagParts.push(`năm đọc được: ${lastDetectedYear}`);
    if (lastParsedCount === 0 && lastDetectedMonth === targetMonthNum) {
      diagParts.push('không tách được dòng dịch vụ');
    }
    const diagSuffix = diagParts.length > 0 ? ` (${diagParts.join(', ')})` : '';

    return {
      items: null,
      reason: 'tab_not_found',
      detectedYear: lastDetectedYear,
      detectedMonth: lastDetectedMonth,
      message: `Không tìm thấy tab "${targetTab}" hợp lệ trong Google Sheet Năm ${targetYear}${diagSuffix}.`
    };
  } catch (e) {
    console.warn(`Error fetching tab ${targetTab}:`, e);
    return {
      items: null,
      reason: 'unreachable',
      message: `Lỗi kết nối Google Sheet Năm ${targetYear}: ${e instanceof Error ? e.message : String(e)}`
    };
  }
}

export async function fetchSingleSheetTab(
  targetUrl: string,
  targetTab: string,
  probeCsv?: string | null,
  targetYear: number = 2026
): Promise<ArchivedCaseReportItem[] | null> {
  const res = await fetchSingleSheetTabDetailed(targetUrl, targetTab, probeCsv, targetYear);
  return res.items;
}
