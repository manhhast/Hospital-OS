import type {
  WeeklyRosterDayColumn,
  WeeklyRosterDayHeadcount,
  WeeklyRosterEmployeeRow,
  WeeklyRosterOverrideEntry,
  WeeklyRosterParsedSheet,
  WeeklyRosterShiftCode,
  WeeklyRosterSubmitPayload,
  WeeklyRosterSymbolDefinition,
  WeeklyRosterWeekSlice,
} from '../types/weeklyRoster';

export const WEEKLY_ROSTER_SPREADSHEET_ID =
  '1qB3q3iS2HEPDnIrOHIdhf1eUqC37xy8P0P9YQbltpys';

export const WEEKLY_ROSTER_SPREADSHEET_URL =
  `https://docs.google.com/spreadsheets/d/${WEEKLY_ROSTER_SPREADSHEET_ID}/edit?gid=655219042#gid=655219042`;

export function buildWeeklyRosterGvizUrl(
  sheetName: string,
  spreadsheetId: string = WEEKLY_ROSTER_SPREADSHEET_ID
): string {
  const safeId = /^[a-zA-Z0-9_-]{20,80}$/.test(spreadsheetId)
    ? spreadsheetId
    : WEEKLY_ROSTER_SPREADSHEET_ID;
  return `https://docs.google.com/spreadsheets/d/${safeId}/gviz/tq?tqx=out:json&sheet=${encodeURIComponent(
    sheetName
  )}`;
}

export function formatWeeklyRosterSheetName(year: number, month: number): string {
  return `Tháng ${String(month).padStart(2, '0')}.${year}`;
}

export function buildWeeklyRosterSheetNameCandidates(sheetName: string): string[] {
  const trimmed = String(sheetName || '').trim();
  if (!trimmed) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (val: string) => {
    const clean = val.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };

  push(trimmed);
  // Match "Tháng 01.2027" <-> "Tháng 1.2027" (padded vs unpadded month)
  const m = trimmed.match(/^(th[aá]ng)\s+0?(\d{1,2})\s*([./-])\s*(\d{4})$/i);
  if (m) {
    const prefix = m[1];
    const monthNum = Number.parseInt(m[2], 10);
    const sep = m[3];
    const year = m[4];
    if (monthNum >= 1 && monthNum <= 12) {
      push(`${prefix} ${String(monthNum).padStart(2, '0')}${sep}${year}`);
      push(`${prefix} ${monthNum}${sep}${year}`);
    }
  }
  return out;
}

function normalizeSheetTabKey(name: string): string {
  const basic = normalizeRosterNameKey(name);
  const m = basic.match(/^thang\s+0?(\d{1,2})\s*[./-]\s*(\d{4})$/);
  if (m) {
    const monthNum = Number.parseInt(m[1], 10);
    if (monthNum >= 1 && monthNum <= 12) {
      return `thang:${String(monthNum).padStart(2, '0')}.${m[2]}`;
    }
  }
  return basic;
}

export function matchActualSheetTabName(
  requestedSheetName: string,
  availableTabs: string[]
): string | null {
  const trimmedReq = String(requestedSheetName || '').trim();
  if (!trimmedReq || !Array.isArray(availableTabs) || availableTabs.length === 0) {
    return null;
  }

  // 1. Exact match
  for (const tab of availableTabs) {
    if (tab === trimmedReq) return tab;
  }
  // 2. Candidate matches (e.g. "Tháng 01.2027" <-> "Tháng 1.2027")
  const candidates = buildWeeklyRosterSheetNameCandidates(trimmedReq);
  for (const candidate of candidates) {
    const found = availableTabs.find((t) => t.trim() === candidate);
    if (found) return found;
  }
  // 3. Normalized Vietnamese + padded/unpadded month match
  const reqKey = normalizeSheetTabKey(trimmedReq);
  if (reqKey) {
    const found = availableTabs.find((t) => normalizeSheetTabKey(t) === reqKey);
    if (found) return found;
  }
  return null;
}

export const WEEKLY_ROSTER_SYMBOLS: readonly WeeklyRosterSymbolDefinition[] = [
  {
    code: 'X',
    label: 'X - Đi làm cả ngày',
    shortLabel: 'Cả ngày',
    description: 'Đi làm cả ngày',
    category: 'working',
    workWeight: 1,
    leaveWeight: 0,
    badgeClassName:
      'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/45 dark:text-emerald-200 dark:border-emerald-800',
    printFillHex: '#DCFCE7',
  },
  {
    code: '0',
    label: '0 - Nghỉ cả ngày / Nghỉ theo lịch',
    shortLabel: 'Nghỉ lịch',
    description: 'Nghỉ cả ngày / Nghỉ theo lịch',
    category: 'off',
    workWeight: 0,
    leaveWeight: 0,
    badgeClassName:
      'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
    printFillHex: '#F1F5F9',
  },
  {
    code: 'S',
    label: 'S - Làm sáng, Nghỉ chiều',
    shortLabel: 'Làm sáng',
    description: 'Làm sáng, Nghỉ chiều',
    category: 'working',
    workWeight: 0.5,
    leaveWeight: 0,
    badgeClassName:
      'bg-sky-50 text-sky-800 border-sky-200 dark:bg-sky-950/45 dark:text-sky-200 dark:border-sky-800',
    printFillHex: '#E0F2FE',
  },
  {
    code: 'C',
    label: 'C - Làm chiều, nghỉ sáng',
    shortLabel: 'Làm chiều',
    description: 'Làm chiều, nghỉ sáng',
    category: 'working',
    workWeight: 0.5,
    leaveWeight: 0,
    badgeClassName:
      'bg-blue-50 text-blue-800 border-blue-200 dark:bg-blue-950/45 dark:text-blue-200 dark:border-blue-800',
    printFillHex: '#DBEAFE',
  },
  {
    code: 'P',
    label: 'P - Đăng ký nghỉ phép',
    shortLabel: 'Nghỉ phép',
    description: 'Đăng ký nghỉ phép',
    category: 'off',
    workWeight: 0,
    leaveWeight: 1,
    badgeClassName:
      'bg-amber-50 text-amber-800 border-amber-300 dark:bg-amber-950/45 dark:text-amber-200 dark:border-amber-700',
    printFillHex: '#FEF3C7',
  },
  {
    code: 'H',
    label: 'H - Đi học / Đào tạo',
    shortLabel: 'Đi học',
    description: 'Đi học / Đào tạo',
    category: 'off',
    workWeight: 0,
    leaveWeight: 0,
    badgeClassName:
      'bg-violet-50 text-violet-800 border-violet-200 dark:bg-violet-950/45 dark:text-violet-200 dark:border-violet-800',
    printFillHex: '#EDE9FE',
  },
  {
    code: 'T',
    label: 'T - Đi khám tuyến / Công tác ngoài viện',
    shortLabel: 'Khám tuyến',
    description: 'Đi khám tuyến / Công tác ngoài viện',
    category: 'off',
    workWeight: 0,
    leaveWeight: 0,
    badgeClassName:
      'bg-orange-50 text-orange-800 border-orange-200 dark:bg-orange-950/45 dark:text-orange-200 dark:border-orange-800',
    printFillHex: '#FFEDD5',
  },
  {
    code: 'NB',
    label: 'NB - Đăng ký nghỉ bù',
    shortLabel: 'Nghỉ bù',
    description: 'Đăng ký nghỉ bù',
    category: 'off',
    workWeight: 0,
    leaveWeight: 0,
    badgeClassName:
      'bg-yellow-50 text-yellow-800 border-yellow-200 dark:bg-yellow-950/45 dark:text-yellow-200 dark:border-yellow-800',
    printFillHex: '#FEF9C3',
  },
  {
    code: 'TS',
    label: 'TS - Nghỉ thai sản',
    shortLabel: 'Thai sản',
    description: 'Nghỉ thai sản',
    category: 'off',
    workWeight: 0,
    leaveWeight: 0,
    badgeClassName:
      'bg-pink-50 text-pink-800 border-pink-200 dark:bg-pink-950/45 dark:text-pink-200 dark:border-pink-800',
    printFillHex: '#FCE7F3',
  },
  {
    code: 'S/NB',
    label: 'S/NB - Làm sáng, chiều nghỉ bù',
    shortLabel: 'Sáng / NB',
    description: 'Làm sáng, chiều nghỉ bù',
    category: 'working',
    workWeight: 0.5,
    leaveWeight: 0,
    badgeClassName:
      'bg-cyan-50 text-cyan-800 border-cyan-200 dark:bg-cyan-950/45 dark:text-cyan-200 dark:border-cyan-800',
    printFillHex: '#CFFAFE',
  },
  {
    code: 'C/NB',
    label: 'C/NB - Sáng nghỉ bù, làm chiều',
    shortLabel: 'Chiều / NB',
    description: 'Sáng nghỉ bù, làm chiều',
    category: 'working',
    workWeight: 0.5,
    leaveWeight: 0,
    badgeClassName:
      'bg-teal-50 text-teal-800 border-teal-200 dark:bg-teal-950/45 dark:text-teal-200 dark:border-teal-800',
    printFillHex: '#CCFBF1',
  },
  {
    code: 'S/P',
    label: 'S/P - Sáng làm, chiều nghỉ phép',
    shortLabel: 'Sáng / Phép',
    description: 'Sáng làm, chiều nghỉ phép',
    category: 'working',
    workWeight: 0.5,
    leaveWeight: 0.5,
    badgeClassName:
      'bg-lime-50 text-lime-800 border-lime-300 dark:bg-lime-950/45 dark:text-lime-200 dark:border-lime-700',
    printFillHex: '#ECFCCB',
  },
  {
    code: 'C/P',
    label: 'C/P - Sáng nghỉ phép, làm chiều',
    shortLabel: 'Chiều / Phép',
    description: 'Sáng nghỉ phép, làm chiều',
    category: 'working',
    workWeight: 0.5,
    leaveWeight: 0.5,
    badgeClassName:
      'bg-indigo-50 text-indigo-800 border-indigo-200 dark:bg-indigo-950/45 dark:text-indigo-200 dark:border-indigo-800',
    printFillHex: '#E0E7FF',
  },
  {
    code: 'Ô',
    label: 'Ô - Nghỉ ốm',
    shortLabel: 'Nghỉ ốm',
    description: 'Nghỉ ốm',
    category: 'off',
    workWeight: 0,
    leaveWeight: 0,
    badgeClassName:
      'bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/45 dark:text-rose-200 dark:border-rose-800',
    printFillHex: '#FFE4E6',
  },
];

const SYMBOL_MAP = new Map<string, WeeklyRosterSymbolDefinition>(
  WEEKLY_ROSTER_SYMBOLS.map((item) => [item.code.toUpperCase(), item])
);

export function normalizeRosterShiftCode(rawCode?: string | null): string {
  const cleaned = String(rawCode ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .replace(/\s+/g, '');
  if (!cleaned) return '';
  if (cleaned === 'O' || cleaned === 'o' || cleaned === '0') {
    return '0';
  }
  const upper = cleaned.toUpperCase();
  if (upper === 'Ô' || upper === 'O^') return 'Ô';
  return upper;
}

export function getWeeklyRosterSymbolDef(
  rawCode?: string | null
): WeeklyRosterSymbolDefinition | null {
  const code = normalizeRosterShiftCode(rawCode);
  if (!code) return null;
  return SYMBOL_MAP.get(code) || null;
}

export function getRosterBadgeDisplay(rawCode?: string | null): {
  code: string;
  description: string;
  className: string;
  printFillHex: string;
  category: 'working' | 'off' | 'empty';
} {
  const code = normalizeRosterShiftCode(rawCode);
  if (!code) {
    return {
      code: '',
      description: 'Chưa đăng ký',
      className:
        'bg-white text-slate-400 border-dashed border-slate-200 dark:bg-slate-900/40 dark:text-slate-500 dark:border-slate-700',
      printFillHex: '#FFFFFF',
      category: 'empty',
    };
  }
  const def = SYMBOL_MAP.get(code);
  if (def) {
    return {
      code: def.code,
      description: def.description,
      className: def.badgeClassName,
      printFillHex: def.printFillHex,
      category: def.category,
    };
  }
  if (code === 'KL') {
    return {
      code: 'KL',
      description: 'Nghỉ không lương',
      className:
        'bg-stone-100 text-stone-700 border-stone-300 dark:bg-stone-900/50 dark:text-stone-300 dark:border-stone-700',
      printFillHex: '#F5F5F4',
      category: 'off',
    };
  }
  return {
    code,
    description: `Ký hiệu: ${code}`,
    className:
      'bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-600',
    printFillHex: '#F1F5F9',
    category: 'off',
  };
}

export function normalizeDepartmentCell(raw?: string | null): string {
  return String(raw ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s*-\s*/g, ' - ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeRosterNameKey(raw?: string | null): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function isClsDepartmentName(department?: string | null): boolean {
  const norm = normalizeRosterNameKey(department);
  if (!norm) return false;
  return (
    norm === 'cls' ||
    norm === 'can lam sang' ||
    norm === 'khoa cls' ||
    norm === 'khoa can lam sang' ||
    /\bcls\b/.test(norm) ||
    norm.includes('can lam sang')
  );
}

export function computeEmployeeRosterTotals(days: Record<string, string>): {
  totalWorkDays: number;
  totalLeaveDays: number;
} {
  let work = 0;
  let leave = 0;
  for (const val of Object.values(days)) {
    const code = normalizeRosterShiftCode(val);
    if (!code) continue;
    const def = SYMBOL_MAP.get(code);
    if (def) {
      work += def.workWeight;
      leave += def.leaveWeight;
    }
  }
  return {
    totalWorkDays: Math.round(work * 10) / 10,
    totalLeaveDays: Math.round(leave * 10) / 10,
  };
}

const WEEKDAY_VI_FULL = [
  'Chủ Nhật',
  'Thứ 2',
  'Thứ 3',
  'Thứ 4',
  'Thứ 5',
  'Thứ 6',
  'Thứ 7',
];
const WEEKDAY_VI_SHORT = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];

export function buildMonthDayColumns(year: number, month: number): WeeklyRosterDayColumn[] {
  const daysInMonth = new Date(year, month, 0).getDate();
  const cols: WeeklyRosterDayColumn[] = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const dt = new Date(year, month - 1, d);
    const jsDay = dt.getDay(); // 0=Sun..6=Sat
    const weekdayIndex = jsDay === 0 ? 7 : jsDay; // 1=Mon..7=Sun
    const dd = String(d).padStart(2, '0');
    const mm = String(month).padStart(2, '0');
    cols.push({
      day: dd,
      dayNumber: d,
      weekdayLabel: WEEKDAY_VI_FULL[jsDay],
      weekdayShort: WEEKDAY_VI_SHORT[jsDay],
      weekdayIndex,
      dateDisplay: `${dd}/${mm}/${year}`,
      dateShort: `${dd}/${mm}`,
      isWeekend: weekdayIndex === 6 || weekdayIndex === 7,
      inMonth: true,
    });
  }
  return cols;
}

const WEEK_SLOT_DEFS: ReadonlyArray<{
  weekdayIndex: number;
  weekdayLabel: string;
  weekdayShort: string;
}> = [
  { weekdayIndex: 1, weekdayLabel: 'Thứ 2', weekdayShort: 'T2' },
  { weekdayIndex: 2, weekdayLabel: 'Thứ 3', weekdayShort: 'T3' },
  { weekdayIndex: 3, weekdayLabel: 'Thứ 4', weekdayShort: 'T4' },
  { weekdayIndex: 4, weekdayLabel: 'Thứ 5', weekdayShort: 'T5' },
  { weekdayIndex: 5, weekdayLabel: 'Thứ 6', weekdayShort: 'T6' },
  { weekdayIndex: 6, weekdayLabel: 'Thứ 7', weekdayShort: 'T7' },
  { weekdayIndex: 7, weekdayLabel: 'Chủ Nhật', weekdayShort: 'CN' },
];

/**
 * Splits a calendar month into weeks aligned to Monday..Sunday.
 * Example Dec 2026:
 * - Tuần 1: 01/12 - 06/12/2026
 * - Tuần 2: 07/12 - 13/12/2026
 */
export function splitMonthIntoWeeks(
  year: number,
  month: number
): WeeklyRosterWeekSlice[] {
  const allDays = buildMonthDayColumns(year, month);
  const weeks: WeeklyRosterWeekSlice[] = [];
  let bucket: WeeklyRosterDayColumn[] = [];

  for (const dayCol of allDays) {
    bucket.push(dayCol);
    if (dayCol.weekdayIndex === 7 || dayCol.dayNumber === allDays.length) {
      const weekNumber = weeks.length + 1;
      const first = bucket[0];
      const last = bucket[bucket.length - 1];
      const slotMap = new Map<number, WeeklyRosterDayColumn>();
      bucket.forEach((d) => slotMap.set(d.weekdayIndex, d));

      weeks.push({
        weekNumber,
        label: `Tuần ${weekNumber}`,
        rangeLabel: `${first.dateShort} - ${last.dateDisplay}`,
        slots: WEEK_SLOT_DEFS.map((slot) => ({
          ...slot,
          dayInfo: slotMap.get(slot.weekdayIndex) || null,
        })),
        inMonthDays: bucket,
      });
      bucket = [];
    }
  }

  return weeks;
}

export function getDefaultWeekNumberForMonth(
  year: number,
  month: number,
  referenceDate: Date = new Date()
): number {
  const weeks = splitMonthIntoWeeks(year, month);
  if (weeks.length === 0) return 1;
  if (
    referenceDate.getFullYear() === year &&
    referenceDate.getMonth() + 1 === month
  ) {
    const todayDay = referenceDate.getDate();
    const matched = weeks.find((w) =>
      w.inMonthDays.some((d) => d.dayNumber === todayDay)
    );
    if (matched) return matched.weekNumber;
  }
  return 1;
}

function parseLocaleDecimal(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  const str = String(raw ?? '').trim().replace(',', '.');
  if (!str) return null;
  const num = Number(str);
  return Number.isFinite(num) ? num : null;
}

function extractGvizCellText(cell: { v?: unknown; f?: string } | null | undefined): string {
  if (!cell) return '';
  if (cell.f !== undefined && cell.f !== null && String(cell.f).trim() !== '') {
    return String(cell.f).trim();
  }
  if (cell.v !== undefined && cell.v !== null) {
    return String(cell.v).trim();
  }
  return '';
}

function isSummaryOrFooterRow(sttRaw: string, nameRaw: string): boolean {
  const nameNorm = normalizeRosterNameKey(nameRaw);
  if (!nameNorm) return true;
  if (
    nameNorm.startsWith('tong') ||
    nameNorm.includes('tong so:') ||
    nameNorm.includes('tong cong') ||
    nameNorm.includes('nguoi lap') ||
    nameNorm.includes('truong khoa') ||
    nameNorm.includes('phong dieu duong')
  ) {
    return true;
  }
  if (!sttRaw && /\bnguoi\b/.test(nameNorm)) {
    return true;
  }
  return false;
}

export function parseGvizResponseText(params: {
  rawText: string;
  sheetName: string;
  year: number;
  month: number;
}): WeeklyRosterParsedSheet {
  const { rawText, sheetName, year, month } = params;
  const match = rawText.match(/google\.visualization\.Query\.setResponse\(([\s\S]*?)\)\s*;?\s*$/);
  if (!match) {
    throw new Error('Không đọc được định dạng phản hồi từ Google Sheet (gviz JSON).');
  }

  let payload: any;
  try {
    payload = JSON.parse(match[1]);
  } catch {
    throw new Error('Dữ liệu Google Sheet trả về không hợp lệ.');
  }

  if (payload?.status === 'error') {
    const reason = payload?.errors?.[0]?.detailed_message || payload?.errors?.[0]?.message || '';
    throw new Error(
      reason
        ? `Không thể tải sheet "${sheetName}": ${reason}`
        : `Không tìm thấy sheet "${sheetName}" trong bảng tính Google Sheet.`
    );
  }

  const rows: Array<{ c?: Array<{ v?: unknown; f?: string } | null> }> =
    Array.isArray(payload?.table?.rows) ? payload.table.rows : [];

  const defaultDayColumns = buildMonthDayColumns(year, month);
  const daysInMonth = defaultDayColumns.length;

  let hospitalHeader = 'BỆNH VIỆN SÔNG THƯƠNG BẮC GIANG';
  let departmentHeader = 'PHÒNG ĐIỀU DƯỠNG - KIỂM SOÁT NHIỄM KHUẨN';
  let summaryText = '';

  let labelHeaderRowIdx = -1;
  let dayNumberRowIdx = -1;

  // Scan top 15 rows dynamically to locate header rows and titles
  for (let r = 0; r < Math.min(rows.length, 15); r++) {
    const cells = (rows[r]?.c || []).map(extractGvizCellText);
    const joined = cells.filter(Boolean).join(' ');
    const joinedNorm = normalizeRosterNameKey(joined);

    if (joinedNorm.includes('benh vien song thuong')) {
      hospitalHeader = joined.trim();
    } else if (joinedNorm.includes('phong dieu duong')) {
      departmentHeader = joined.trim();
    } else if (joinedNorm.includes('dieu duong:') || joinedNorm.includes('tong :')) {
      summaryText = joined.trim();
    }

    if (
      labelHeaderRowIdx < 0 &&
      cells.some((c) => normalizeRosterNameKey(c).includes('ho va ten'))
    ) {
      labelHeaderRowIdx = r;
    }

    if (dayNumberRowIdx < 0) {
      const has01 = cells.slice(3, 12).some((c) => c === '01' || c === '1');
      const has02 = cells.slice(3, 12).some((c) => c === '02' || c === '2');
      if (has01 && has02) {
        dayNumberRowIdx = r;
      }
    }
  }

  // Fallback indices matching standard sheet structure (Row 8-10 in sheet -> idx 4-6 in gviz)
  if (dayNumberRowIdx < 0) {
    dayNumberRowIdx = labelHeaderRowIdx >= 0 ? labelHeaderRowIdx + 1 : 5;
  }

  // Locate weekday row (typically dayNumberRowIdx + 1)
  let weekdayRowIdx = dayNumberRowIdx + 1;
  if (weekdayRowIdx < rows.length) {
    const nextCells = (rows[weekdayRowIdx]?.c || []).map(extractGvizCellText);
    const looksLikeWeekday = nextCells
      .slice(5, 12)
      .some((c) => /thu\s*[2-7]|chu\s*nhat/i.test(normalizeRosterNameKey(c)));
    if (!looksLikeWeekday) {
      weekdayRowIdx = dayNumberRowIdx;
    }
  }

  const dataStartRowIdx = Math.max(labelHeaderRowIdx, dayNumberRowIdx, weekdayRowIdx) + 1;

  // Determine exact column mapping
  const colMap = {
    stt: 0,
    department: 1,
    fullName: 2,
    gender: 3,
    specialty: 4,
    dayCols: new Map<number, string>(), // colIdx -> '01'..'31'
    workTotalCol: 36, // AK
    leaveTotalCol: 37, // AL
    noteCol: 38, // AM
  };

  if (labelHeaderRowIdx >= 0) {
    const hCells = (rows[labelHeaderRowIdx]?.c || []).map(extractGvizCellText);
    hCells.forEach((txt, idx) => {
      const n = normalizeRosterNameKey(txt);
      if (!n) return;
      if (n === 'stt') colMap.stt = idx;
      else if (n.includes('khoa')) colMap.department = idx;
      else if (n.includes('ho va ten')) colMap.fullName = idx;
      else if (n.includes('gioi tinh')) colMap.gender = idx;
      else if (n.includes('chuyen nganh')) colMap.specialty = idx;
      else if (n.includes('tong ngay cong')) colMap.workTotalCol = idx;
      else if (n.includes('cong phep')) colMap.leaveTotalCol = idx;
      else if (n.includes('ghi chu')) colMap.noteCol = idx;
    });
  }

  const dayRowCells = (rows[dayNumberRowIdx]?.c || []).map(extractGvizCellText);
  dayRowCells.forEach((txt, idx) => {
    if (idx < 4 || idx > 40) return;
    const num = Number.parseInt(txt, 10);
    if (Number.isInteger(num) && num >= 1 && num <= 31 && String(num) === String(Number(txt))) {
      colMap.dayCols.set(idx, String(num).padStart(2, '0'));
    }
  });

  if (colMap.dayCols.size < 20) {
    // Fallback to standard columns F (5) .. AJ (35) for days 1..daysInMonth
    colMap.dayCols.clear();
    for (let d = 1; d <= daysInMonth; d++) {
      colMap.dayCols.set(4 + d, String(d).padStart(2, '0'));
    }
  }

  const employees: WeeklyRosterEmployeeRow[] = [];
  let lastDepartment = '';
  const deptSet = new Set<string>();
  const specSet = new Set<string>();

  for (let r = dataStartRowIdx; r < rows.length; r++) {
    const rawCells = rows[r]?.c || [];
    const getText = (idx: number) => extractGvizCellText(rawCells[idx]);

    const sttText = getText(colMap.stt);
    const deptRaw = normalizeDepartmentCell(getText(colMap.department));
    const fullName = getText(colMap.fullName);

    if (deptRaw) {
      lastDepartment = deptRaw;
    }

    if (isSummaryOrFooterRow(sttText, fullName)) {
      continue;
    }

    const department = deptRaw || lastDepartment || 'Chưa phân khoa';
    const gender = getText(colMap.gender);
    const specialty = getText(colMap.specialty);
    const days: Record<string, string> = {};

    colMap.dayCols.forEach((dayKey, colIdx) => {
      const val = normalizeRosterShiftCode(getText(colIdx));
      if (val) {
        days[dayKey] = val;
      }
    });

    const computed = computeEmployeeRosterTotals(days);
    const sheetWorkDays = parseLocaleDecimal(getText(colMap.workTotalCol));
    const sheetLeaveDays = parseLocaleDecimal(getText(colMap.leaveTotalCol));
    const note = getText(colMap.noteCol);
    const parsedStt = Number.parseInt(sttText, 10);

    deptSet.add(department);
    if (specialty) specSet.add(specialty);

    employees.push({
      rowNumber: r + 4, // approximate 1-based sheet row
      stt: Number.isFinite(parsedStt) ? parsedStt : employees.length + 1,
      department,
      fullName,
      gender,
      specialty,
      days,
      sheetWorkDays,
      sheetLeaveDays,
      totalWorkDays: computed.totalWorkDays,
      totalLeaveDays: computed.totalLeaveDays,
      note,
    });
  }

  return {
    sheetName,
    hospitalHeader,
    departmentHeader,
    summaryText,
    dayColumns: defaultDayColumns,
    employees,
    departments: Array.from(deptSet),
    specialties: Array.from(specSet).sort((a, b) => a.localeCompare(b, 'vi')),
    fetchedAtMs: Date.now(),
  };
}

export function applyOverridesToParsedSheet(
  parsed: WeeklyRosterParsedSheet,
  overrides: WeeklyRosterOverrideEntry[]
): WeeklyRosterParsedSheet {
  if (!overrides || overrides.length === 0) return parsed;
  const overrideByDeptAndName = new Map<string, WeeklyRosterOverrideEntry>();
  const overrideByNameOnly = new Map<string, WeeklyRosterOverrideEntry>();
  for (const ov of overrides) {
    if (ov.sheetName === parsed.sheetName) {
      const nameKey = normalizeRosterNameKey(ov.employeeName);
      if (ov.department) {
        overrideByDeptAndName.set(
          `${normalizeRosterNameKey(ov.department)}::${nameKey}`,
          ov
        );
      } else {
        overrideByNameOnly.set(nameKey, ov);
      }
    }
  }
  if (overrideByDeptAndName.size === 0 && overrideByNameOnly.size === 0) return parsed;

  const nextEmployees = parsed.employees.map((emp) => {
    const nameKey = normalizeRosterNameKey(emp.fullName);
    const deptKey = `${normalizeRosterNameKey(emp.department)}::${nameKey}`;
    const ov =
      overrideByDeptAndName.get(deptKey) || overrideByNameOnly.get(nameKey);
    if (!ov) return emp;

    const baseDays = emp.originalDays ?? { ...emp.days };
    const baseNote = emp.originalNote !== undefined ? emp.originalNote : emp.note;

    const mergedDays = { ...emp.days };
    for (const [dayKeyRaw, rawCode] of Object.entries(ov.days || {})) {
      const dayKey = String(Number.parseInt(dayKeyRaw, 10)).padStart(2, '0');
      const code = normalizeRosterShiftCode(rawCode);
      if (code) {
        mergedDays[dayKey] = code;
      } else {
        delete mergedDays[dayKey];
      }
    }

    const dayKeySet = new Set([...Object.keys(baseDays), ...Object.keys(mergedDays)]);
    const modifiedDays: string[] = [];
    dayKeySet.forEach((dayKey) => {
      const origCode = normalizeRosterShiftCode(baseDays[dayKey] || '');
      const currCode = normalizeRosterShiftCode(mergedDays[dayKey] || '');
      if (origCode !== currCode) {
        modifiedDays.push(dayKey);
      }
    });
    modifiedDays.sort();

    const nextNote = ov.note !== undefined ? ov.note : emp.note;
    const modifiedNote = nextNote.trim() !== (baseNote || '').trim();
    const totals = computeEmployeeRosterTotals(mergedDays);

    return {
      ...emp,
      days: mergedDays,
      note: nextNote,
      originalDays: baseDays,
      originalNote: baseNote,
      modifiedDays,
      modifiedNote,
      totalWorkDays: totals.totalWorkDays,
      totalLeaveDays: totals.totalLeaveDays,
      hasLocalPending: !ov.syncedToGoogleSheet,
      lastSyncedBy: ov.updatedByName,
      lastSyncedAtMs: ov.updatedAtMs,
    };
  });

  return {
    ...parsed,
    employees: nextEmployees,
  };
}

export function computeDailyRosterHeadcounts(
  employees: WeeklyRosterEmployeeRow[],
  days: WeeklyRosterDayColumn[]
): WeeklyRosterDayHeadcount[] {
  return days.map((dayCol) => {
    let workingCount = 0;
    let absentCount = 0;
    let unscheduledCount = 0;
    const breakdown = {
      fullWork: 0,
      halfWork: 0,
      off: 0,
      annualLeave: 0,
      study: 0,
      outreach: 0,
      compLeave: 0,
      maternity: 0,
      sick: 0,
      other: 0,
    };

    for (const emp of employees) {
      const code = normalizeRosterShiftCode(emp.days[dayCol.day]);
      if (!code) {
        unscheduledCount += 1;
        continue;
      }
      if (code === 'X') {
        workingCount += 1;
        breakdown.fullWork += 1;
      } else if (
        code === 'S' ||
        code === 'C' ||
        code === 'S/NB' ||
        code === 'C/NB' ||
        code === 'S/P' ||
        code === 'C/P'
      ) {
        workingCount += 1;
        breakdown.halfWork += 1;
      } else {
        absentCount += 1;
        if (code === '0') breakdown.off += 1;
        else if (code === 'P') breakdown.annualLeave += 1;
        else if (code === 'H') breakdown.study += 1;
        else if (code === 'T') breakdown.outreach += 1;
        else if (code === 'NB') breakdown.compLeave += 1;
        else if (code === 'TS') breakdown.maternity += 1;
        else if (code === 'Ô') breakdown.sick += 1;
        else breakdown.other += 1;
      }
    }

    return {
      day: dayCol.day,
      dateShort: dayCol.dateShort,
      weekdayShort: dayCol.weekdayShort,
      workingCount,
      absentCount,
      unscheduledCount,
      breakdown,
    };
  });
}

export function filterWeeklyRosterEmployees(
  employees: WeeklyRosterEmployeeRow[],
  filters: {
    department?: string;
    specialty?: string;
    searchQuery?: string;
  }
): WeeklyRosterEmployeeRow[] {
  const dept = (filters.department || '').trim();
  const spec = (filters.specialty || '').trim();
  const qNorm = normalizeRosterNameKey(filters.searchQuery || '');

  return employees.filter((emp) => {
    if (dept && dept !== 'ALL' && emp.department !== dept) return false;
    if (spec && spec !== 'ALL' && emp.specialty !== spec) return false;
    if (!qNorm) return true;
    return (
      normalizeRosterNameKey(emp.fullName).includes(qNorm) ||
      normalizeRosterNameKey(emp.department).includes(qNorm) ||
      normalizeRosterNameKey(emp.specialty).includes(qNorm) ||
      normalizeRosterNameKey(emp.note).includes(qNorm)
    );
  });
}

export function resolveWeeklyRosterInputCode(raw?: string | null): {
  valid: boolean;
  code: string;
} {
  const normalized = normalizeRosterShiftCode(raw);
  if (!normalized) {
    return { valid: true, code: '' };
  }
  const def = SYMBOL_MAP.get(normalized);
  if (def) {
    return { valid: true, code: def.code };
  }
  if (normalized === 'KL') {
    return { valid: true, code: 'KL' };
  }
  return { valid: false, code: normalized };
}

export function buildFillRemainingWeekXPayloads(params: {
  sheetName: string;
  employees: WeeklyRosterEmployeeRow[];
  week: WeeklyRosterWeekSlice;
  onlyCls?: boolean;
}): {
  payloads: WeeklyRosterSubmitPayload[];
  filledCellCount: number;
  affectedEmployeeCount: number;
} {
  const onlyCls = params.onlyCls !== false;
  const payloads: WeeklyRosterSubmitPayload[] = [];
  let filledCellCount = 0;

  for (const emp of params.employees) {
    if (onlyCls && !isClsDepartmentName(emp.department)) {
      continue;
    }
    const updates: Array<{ day: string; code: string }> = [];
    for (const dayCol of params.week.inMonthDays) {
      const existing = normalizeRosterShiftCode(emp.days[dayCol.day] || '');
      if (!existing) {
        updates.push({ day: dayCol.day, code: 'X' });
      }
    }
    if (updates.length > 0) {
      filledCellCount += updates.length;
      payloads.push({
        sheetName: params.sheetName,
        employeeName: emp.fullName,
        department: emp.department,
        updates,
      });
    }
  }

  return {
    payloads,
    filledCellCount,
    affectedEmployeeCount: payloads.length,
  };
}

export function resolveDefaultClsDepartmentValue(departments: string[]): string {
  const matched = departments.find((d) => isClsDepartmentName(d));
  return matched || 'CLS';
}

export function filterEmployeesForSyncDepartment(
  employees: WeeklyRosterEmployeeRow[],
  targetDepartment: string
): WeeklyRosterEmployeeRow[] {
  const dept = (targetDepartment || '').trim();
  if (!dept || dept === 'ALL') {
    return employees;
  }
  if (isClsDepartmentName(dept)) {
    return employees.filter((emp) => isClsDepartmentName(emp.department));
  }
  const targetNorm = normalizeRosterNameKey(dept);
  return employees.filter((emp) => normalizeRosterNameKey(emp.department) === targetNorm);
}

export function buildGoogleSyncPayloads(params: {
  sheetName: string;
  employees: WeeklyRosterEmployeeRow[];
  days: WeeklyRosterDayColumn[];
  targetDepartment: string;
}): {
  payloads: WeeklyRosterSubmitPayload[];
  targetEmployeeCount: number;
  totalCellCount: number;
} {
  const matchedEmployees = filterEmployeesForSyncDepartment(
    params.employees,
    params.targetDepartment
  );
  if (matchedEmployees.length === 0 || params.days.length === 0) {
    return { payloads: [], targetEmployeeCount: 0, totalCellCount: 0 };
  }

  const payloads: WeeklyRosterSubmitPayload[] = [];
  let totalCellCount = 0;

  for (const emp of matchedEmployees) {
    const updates = params.days.map((dayCol) => ({
      day: dayCol.day,
      code: normalizeRosterShiftCode(emp.days[dayCol.day] || ''),
    }));
    totalCellCount += updates.length;
    payloads.push({
      sheetName: params.sheetName,
      employeeName: emp.fullName,
      department: emp.department,
      updates,
    });
  }

  return {
    payloads,
    targetEmployeeCount: payloads.length,
    totalCellCount,
  };
}

export const RECOMMENDED_GOOGLE_APPS_SCRIPT_CODE = `/**
 * Google Apps Script Web App - Đồng bộ 2 chiều Lịch Làm Việc Tuần
 * Triển khai: Tiện ích mở rộng -> Apps Script -> Triển khai -> Ứng dụng web
 * Quyền truy cập: Bất kỳ ai (Anyone) | Thực thi với tư cách: Tôi (Me)
 */
function doPost(e) {
  try {
    var payload = JSON.parse(e.postData.contents || "{}");
    var sheetName = String(payload.sheetName || "").trim();
    var employeeName = String(payload.employeeName || "").trim();
    var updates = Array.isArray(payload.updates) ? payload.updates : [];
    var note = payload.note !== undefined && payload.note !== null ? String(payload.note) : null;

    if (!sheetName || !employeeName) {
      return jsonOut({ success: false, error: "Thiếu sheetName hoặc employeeName" });
    }

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = findMatchingSheet(ss, sheetName);
    if (!sheet) {
      var names = ss.getSheets().map(function(s) { return s.getName(); }).join(", ");
      return jsonOut({
        success: false,
        error: "Không tìm thấy sheet: " + sheetName + (names ? " (Hiện có: " + names + ")" : "")
      });
    }

    // Dò hàng tiêu đề ngày 01..31 (hàng 8..10, hỗ trợ cả ô số, text '01'..'31' và kiểu Date)
    var dayColMap = {};
    var matchedDayCols = 0;
    var headerDisplayRows = sheet.getRange(8, 1, 3, 42).getDisplayValues();
    var headerRawRows = sheet.getRange(8, 1, 3, 42).getValues();
    var rowPriority = [1, 0, 2]; // Ưu tiên hàng 9 (index 1), sau đó hàng 8 và 10

    for (var rp = 0; rp < rowPriority.length; rp++) {
      var rowIdx = rowPriority[rp];
      var dispRow = headerDisplayRows[rowIdx];
      var rawRow = headerRawRows[rowIdx];
      var tempMap = {};
      var tempCount = 0;

      for (var c = 4; c < 40; c++) {
        var dayNum = NaN;
        var rawVal = rawRow[c];
        var dispVal = String(dispRow[c] || "").trim();

        if (rawVal instanceof Date && !isNaN(rawVal.getTime())) {
          dayNum = rawVal.getDate();
        } else if (/^0?\\d{1,2}$/.test(dispVal)) {
          dayNum = parseInt(dispVal, 10);
        } else if (typeof rawVal === "number" && rawVal >= 1 && rawVal <= 31 && Math.floor(rawVal) === rawVal) {
          dayNum = rawVal;
        }

        if (!isNaN(dayNum) && dayNum >= 1 && dayNum <= 31) {
          tempMap[String(dayNum)] = c + 1;
          tempMap[("0" + dayNum).slice(-2)] = c + 1;
          tempCount++;
        }
      }

      if (tempCount >= 20) {
        dayColMap = tempMap;
        matchedDayCols = tempCount;
        break;
      }
    }

    // Fallback chuẩn cột F (6) .. AJ (36) tương ứng ngày 01..31
    if (matchedDayCols < 20) {
      for (var d = 1; d <= 31; d++) {
        dayColMap[String(d)] = 5 + d;
        dayColMap[("0" + d).slice(-2)] = 5 + d;
      }
    }

    // Tìm dòng của nhân viên trong cột C (từ hàng 11 trở đi)
    var lastRow = sheet.getLastRow();
    var nameValues = sheet.getRange(11, 3, Math.max(1, lastRow - 10), 1).getDisplayValues();
    var targetRow = -1;
    var normTarget = normalizeVi(employeeName);

    for (var r = 0; r < nameValues.length; r++) {
      if (normalizeVi(nameValues[r][0]) === normTarget) {
        targetRow = 11 + r;
        break;
      }
    }

    if (targetRow < 0) {
      return jsonOut({ success: false, error: "Không tìm thấy nhân viên: " + employeeName });
    }

    var writtenCells = 0;
    for (var i = 0; i < updates.length; i++) {
      var u = updates[i];
      var dayKeyNum = String(parseInt(u.day, 10));
      var col = dayColMap[dayKeyNum] || dayColMap[String(u.day)];
      if (col) {
        sheet.getRange(targetRow, col).setValue(String(u.code || "").trim());
        writtenCells++;
      }
    }

    if (note !== null) {
      // Cột AM (39): Ghi chú (chỉ ghi khi payload có truyền note)
      sheet.getRange(targetRow, 39).setValue(note);
    }

    SpreadsheetApp.flush();

    return jsonOut({
      success: true,
      sheetName: sheetName,
      employeeName: employeeName,
      updatedRow: targetRow,
      updatedCount: writtenCells
    });
  } catch (err) {
    return jsonOut({ success: false, error: String(err) });
  }
}

function normalizeVi(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\\u0300-\\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .replace(/\\s+/g, " ")
    .trim();
}

function normalizeSheetKey(name) {
  var basic = normalizeVi(name);
  var m = basic.match(/^thang\\s+0?(\\d{1,2})\\s*[./-]\\s*(\\d{4})$/);
  if (m) {
    var mm = parseInt(m[1], 10);
    if (mm >= 1 && mm <= 12) {
      return "thang:" + ("0" + mm).slice(-2) + "." + m[2];
    }
  }
  return basic;
}

function findMatchingSheet(ss, requestedName) {
  var exact = ss.getSheetByName(requestedName);
  if (exact) return exact;
  var reqKey = normalizeSheetKey(requestedName);
  var sheets = ss.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    if (sheets[i].getName().trim() === String(requestedName || "").trim()) {
      return sheets[i];
    }
  }
  for (var j = 0; j < sheets.length; j++) {
    if (normalizeSheetKey(sheets[j].getName()) === reqKey) {
      return sheets[j];
    }
  }
  return null;
}

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
`;
