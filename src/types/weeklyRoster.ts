export type WeeklyRosterShiftCode =
  | 'X'
  | '0'
  | 'S'
  | 'C'
  | 'P'
  | 'H'
  | 'T'
  | 'NB'
  | 'TS'
  | 'S/NB'
  | 'C/NB'
  | 'S/P'
  | 'C/P'
  | 'Ô';

export type WeeklyRosterSymbolCategory = 'working' | 'off';

export interface WeeklyRosterSymbolDefinition {
  code: WeeklyRosterShiftCode;
  label: string;
  shortLabel: string;
  description: string;
  category: WeeklyRosterSymbolCategory;
  workWeight: number;
  leaveWeight: number;
  badgeClassName: string;
  printFillHex: string;
}

export interface WeeklyRosterEmployeeRow {
  rowNumber: number; // 1-based visual sheet row hint
  stt: number;
  department: string;
  fullName: string;
  gender: string;
  specialty: string;
  days: Record<string, string>; // key: '01'..'31' -> shift code
  sheetWorkDays?: number | null;
  sheetLeaveDays?: number | null;
  totalWorkDays: number;
  totalLeaveDays: number;
  note: string;
  originalDays?: Record<string, string>;
  originalNote?: string;
  modifiedDays?: string[];
  modifiedNote?: boolean;
  hasLocalPending?: boolean;
  lastSyncedBy?: string;
  lastSyncedAtMs?: number;
}

export interface WeeklyRosterDayColumn {
  day: string; // '01'..'31'
  dayNumber: number;
  weekdayLabel: string; // 'Thứ 2'..'Chủ Nhật'
  weekdayShort: string; // 'T2'..'CN'
  weekdayIndex: number; // 1 (Mon) .. 7 (Sun)
  dateDisplay: string; // '07/12/2026'
  dateShort: string; // '07/12'
  isWeekend: boolean;
  inMonth: boolean;
}

export interface WeeklyRosterWeekSlice {
  weekNumber: number; // 1..6
  label: string; // 'Tuần 2'
  rangeLabel: string; // '07/12 - 13/12/2026'
  slots: Array<{
    weekdayIndex: number; // 1..7 (Mon..Sun)
    weekdayLabel: string; // 'Thứ 2'..'Chủ Nhật'
    weekdayShort: string; // 'T2'..'CN'
    dayInfo: WeeklyRosterDayColumn | null;
  }>;
  inMonthDays: WeeklyRosterDayColumn[];
}

export interface WeeklyRosterParsedSheet {
  sheetName: string;
  hospitalHeader: string;
  departmentHeader: string;
  summaryText: string;
  dayColumns: WeeklyRosterDayColumn[];
  employees: WeeklyRosterEmployeeRow[];
  departments: string[];
  specialties: string[];
  fetchedAtMs: number;
}

export interface WeeklyRosterDayHeadcount {
  day: string;
  dateShort: string;
  weekdayShort: string;
  workingCount: number;
  absentCount: number;
  unscheduledCount: number;
  breakdown: {
    fullWork: number; // X
    halfWork: number; // S, C, S/NB, C/NB, S/P, C/P
    off: number; // 0
    annualLeave: number; // P
    study: number; // H
    outreach: number; // T
    compLeave: number; // NB
    maternity: number; // TS
    sick: number; // Ô
    other: number;
  };
}

export interface WeeklyRosterDayUpdate {
  day: string; // '01'..'31' or '1'..'31'
  code: string;
}

export interface WeeklyRosterSubmitPayload {
  sheetName: string;
  employeeName: string;
  department?: string;
  updates: WeeklyRosterDayUpdate[];
  note?: string;
}

export interface WeeklyRosterConfigState {
  hasAppsScriptUrl: boolean;
  appsScriptUrl: string;
  canEditConfig: boolean;
  updatedAtMs?: number;
  updatedByName?: string;
}

export interface WeeklyRosterOverrideEntry {
  sheetName: string;
  employeeName: string;
  department?: string;
  days: Record<string, string>;
  note?: string;
  updatedAtMs: number;
  updatedById?: string;
  updatedByName?: string;
  syncedToGoogleSheet: boolean;
}
