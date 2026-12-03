const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;
const INTERNAL_FILE_PATH_RE = /^\/api\/files\/[a-zA-Z0-9_-]{4,80}(\?download=(1|true))?$/;
const SPREADSHEET_ID_RE = /^[a-zA-Z0-9-_]{15,120}$/;

export function isValidSpreadsheetId(rawId?: unknown): boolean {
  const clean = String(rawId || "").trim();
  return SPREADSHEET_ID_RE.test(clean);
}

export function sanitizeExternalUrl(
  rawUrl?: unknown,
  options?: { allowInternalFiles?: boolean; fallback?: string }
): string {
  const fallback = options?.fallback ?? "";
  const allowInternalFiles = options?.allowInternalFiles !== false;
  if (typeof rawUrl !== "string") return fallback;

  const clean = rawUrl.replace(CONTROL_CHARS_RE, "").trim();
  if (!clean) return fallback;

  if (allowInternalFiles && INTERNAL_FILE_PATH_RE.test(clean)) {
    return clean;
  }

  try {
    const parsed = new URL(clean);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== "https:" && protocol !== "http:") {
      return fallback;
    }
    // Block credential-in-URL phishing tricks like https://drive.google.com@evil.example
    if (parsed.username || parsed.password) {
      return fallback;
    }
    return parsed.toString();
  } catch {
    return fallback;
  }
}

export function sanitizePhoneHref(rawPhone?: unknown): string {
  const digitsAndPlus = String(rawPhone || "")
    .replace(CONTROL_CHARS_RE, "")
    .replace(/[^0-9+]/g, "");
  if (!/[0-9]{3,}/.test(digitsAndPlus)) {
    return "#";
  }
  const normalized = digitsAndPlus.startsWith("+")
    ? `+${digitsAndPlus.slice(1).replace(/\+/g, "")}`
    : digitsAndPlus.replace(/\+/g, "");
  return `tel:${normalized}`;
}
