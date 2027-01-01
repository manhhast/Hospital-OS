import type {
  AnnualLeaveBalanceRecord,
  AttendanceAuditLogItem,
  AttendanceImportHistoryItem,
  AttendanceLeaveRequest,
  AttendancePeriodMeta,
  AttendancePublicHoliday,
  AttendanceRecordCell,
  AttendanceSettingsConfig,
  AttendanceSymbolRule,
} from '../types/attendance';
import { postgresSyncService } from './postgresSyncService';
import { storageService } from './storageService';

export interface AttendanceBootstrapPayload {
  symbols: AttendanceSymbolRule[];
  settings: AttendanceSettingsConfig;
  periodMeta: AttendancePeriodMeta;
  monthCells: AttendanceRecordCell[];
  yearRecords: AttendanceRecordCell[];
  balances: AnnualLeaveBalanceRecord[];
  leaveRequests: AttendanceLeaveRequest[];
}

export interface BatchRecordChangeInput {
  userId: string;
  employeeName?: string;
  dayOfMonth: number;
  symbolCode: string;
  rawSymbol?: string;
  note?: string;
}

export interface BatchSaveResponse {
  periodMeta: AttendancePeriodMeta;
  updatedCells: AttendanceRecordCell[];
  clearedIds: string[];
}

function buildAttendanceHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...postgresSyncService.getAuthHeaders(extra),
  };
}

async function parseJsonOrThrow<T>(res: Response): Promise<T> {
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    throw new Error(`Lỗi máy chủ (${res.status})`);
  }
  if (!res.ok || !json?.success) {
    const err = new Error(json?.error || `Yêu cầu thất bại (${res.status})`) as Error & {
      status?: number;
      conflict?: boolean;
      serverPeriodVersion?: number;
      updatedByName?: string;
    };
    err.status = res.status;
    err.conflict = Boolean(json?.conflict);
    err.serverPeriodVersion = json?.serverPeriodVersion;
    err.updatedByName = json?.updatedByName;
    throw err;
  }
  return json.data as T;
}

export const attendanceService = {
  async fetchBootstrap(year: number, month: number): Promise<AttendanceBootstrapPayload> {
    const res = await fetch(`/api/attendance/bootstrap?year=${year}&month=${month}`, {
      method: 'GET',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
    });
    return parseJsonOrThrow<AttendanceBootstrapPayload>(res);
  },

  async saveRecordBatch(payload: {
    year: number;
    month: number;
    mode: 'manual' | 'bulk_paste' | 'excel_import';
    changes: BatchRecordChangeInput[];
    expectedPeriodVersion?: number;
    forceOverwrite?: boolean;
    importSource?: string;
    importSummary?: {
      fileName: string;
      totalRows: number;
      importedCount: number;
      skippedCount: number;
    };
  }): Promise<BatchSaveResponse> {
    const res = await fetch('/api/attendance/records/batch', {
      method: 'POST',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
      body: JSON.stringify(payload),
    });
    return parseJsonOrThrow<BatchSaveResponse>(res);
  },

  async updatePeriodMeta(payload: {
    year: number;
    month: number;
    status?: 'open' | 'locked';
    hospitalName?: string;
    departmentTitle?: string;
    signers?: Partial<AttendancePeriodMeta['signers']>;
  }): Promise<AttendancePeriodMeta> {
    const res = await fetch('/api/attendance/period/meta', {
      method: 'PUT',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
      body: JSON.stringify(payload),
    });
    return parseJsonOrThrow<AttendancePeriodMeta>(res);
  },

  async recalculatePeriod(year: number, month: number): Promise<{
    updatedCount: number;
    cells: AttendanceRecordCell[];
  }> {
    const res = await fetch('/api/attendance/period/recalculate', {
      method: 'POST',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
      body: JSON.stringify({ year, month }),
    });
    return parseJsonOrThrow<{ updatedCount: number; cells: AttendanceRecordCell[] }>(res);
  },

  async saveSymbolRule(rule: Partial<AttendanceSymbolRule>): Promise<AttendanceSymbolRule> {
    const res = await fetch('/api/attendance/symbols', {
      method: 'POST',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
      body: JSON.stringify(rule),
    });
    return parseJsonOrThrow<AttendanceSymbolRule>(res);
  },

  async saveLeaveBalances(
    items: Array<Partial<AnnualLeaveBalanceRecord> & { year: number; userId: string }>,
    importSummary?: {
      fileName: string;
      totalRows: number;
      importedCount: number;
      skippedCount: number;
    }
  ): Promise<AnnualLeaveBalanceRecord[]> {
    const res = await fetch('/api/attendance/leave-balances', {
      method: 'PUT',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
      body: JSON.stringify({ items, importSummary }),
    });
    return parseJsonOrThrow<AnnualLeaveBalanceRecord[]>(res);
  },

  async fetchLeaveRequests(year?: number): Promise<AttendanceLeaveRequest[]> {
    const url = year ? `/api/attendance/leave-requests?year=${year}` : '/api/attendance/leave-requests';
    const res = await fetch(url, {
      method: 'GET',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
    });
    return parseJsonOrThrow<AttendanceLeaveRequest[]>(res);
  },

  async saveLeaveRequest(
    payload: Partial<AttendanceLeaveRequest>
  ): Promise<AttendanceLeaveRequest> {
    const res = await fetch('/api/attendance/leave-requests', {
      method: 'POST',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
      body: JSON.stringify(payload),
    });
    return parseJsonOrThrow<AttendanceLeaveRequest>(res);
  },

  async transitionLeaveRequestStatus(
    requestId: string,
    status: 'Submitted' | 'Approved' | 'Rejected' | 'Cancelled',
    reviewNote?: string,
    overwriteConflicts = false
  ): Promise<{
    request: AttendanceLeaveRequest;
    syncedCells: AttendanceRecordCell[];
    skippedConflicts: Array<{ date: string; existingSymbol: string }>;
  }> {
    const res = await fetch(`/api/attendance/leave-requests/${encodeURIComponent(requestId)}/status`, {
      method: 'POST',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
      body: JSON.stringify({ status, reviewNote, overwriteConflicts }),
    });
    return parseJsonOrThrow<{
      request: AttendanceLeaveRequest;
      syncedCells: AttendanceRecordCell[];
      skippedConflicts: Array<{ date: string; existingSymbol: string }>;
    }>(res);
  },

  async deleteLeaveRequest(requestId: string): Promise<{ deletedId: string }> {
    const res = await fetch(`/api/attendance/leave-requests/${encodeURIComponent(requestId)}`, {
      method: 'DELETE',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
    });
    return parseJsonOrThrow<{ deletedId: string }>(res);
  },

  async cascadeOrgNames(payload: {
    oldDepartment?: string;
    newDepartment?: string;
    oldRoom?: string;
    newRoom?: string;
    userId?: string;
    oldName?: string;
    newName?: string;
  }): Promise<{ updatedCount: number }> {
    const res = await fetch('/api/attendance/cascade-org-names', {
      method: 'POST',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
      body: JSON.stringify(payload),
    });
    return parseJsonOrThrow<{ updatedCount: number }>(res);
  },

  async updateSettings(
    settings: Partial<AttendanceSettingsConfig>
  ): Promise<AttendanceSettingsConfig> {
    const res = await fetch('/api/attendance/settings', {
      method: 'PUT',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
      body: JSON.stringify(settings),
    });
    return parseJsonOrThrow<AttendanceSettingsConfig>(res);
  },

  async saveStaffOrder(
    staffOrder: string[],
    excludedStaffIds?: string[],
    periodOptions?: { periodKey: string; periodExcludedStaffIds: string[] }
  ): Promise<AttendanceSettingsConfig> {
    const res = await fetch('/api/attendance/staff-order', {
      method: 'PUT',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
      body: JSON.stringify({
        staffOrder,
        ...(excludedStaffIds !== undefined ? { excludedStaffIds } : {}),
        ...(periodOptions
          ? {
              periodKey: periodOptions.periodKey,
              periodExcludedStaffIds: periodOptions.periodExcludedStaffIds,
            }
          : {}),
      }),
    });
    return parseJsonOrThrow<AttendanceSettingsConfig>(res);
  },

  async saveHospitalHolidays(
    holidays: AttendancePublicHoliday[]
  ): Promise<AttendanceSettingsConfig> {
    const res = await fetch('/api/attendance/holidays', {
      method: 'PUT',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
      body: JSON.stringify({ holidays }),
    });
    return parseJsonOrThrow<AttendanceSettingsConfig>(res);
  },

  async fetchAuditLogs(limit = 150): Promise<AttendanceAuditLogItem[]> {
    const res = await fetch(`/api/attendance/audit-logs?limit=${limit}`, {
      method: 'GET',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
    });
    return parseJsonOrThrow<AttendanceAuditLogItem[]>(res);
  },

  async fetchImportHistory(): Promise<AttendanceImportHistoryItem[]> {
    const res = await fetch('/api/attendance/import-history', {
      method: 'GET',
      headers: buildAttendanceHeaders(),
      credentials: 'include',
    });
    return parseJsonOrThrow<AttendanceImportHistoryItem[]>(res);
  },
};
