import React, { useEffect, useMemo, useState } from 'react';
import { History, Search, RefreshCw, X, ShieldCheck, CalendarCheck2 } from 'lucide-react';
import { AuditLogItem } from '../../types/hospital';
import { AttendanceAuditLogItem } from '../../types/attendance';
import { storageService } from '../../services/storageService';
import { attendanceService } from '../../services/attendanceService';

function safeFormatAuditPayload(raw?: string): string {
  if (!raw) return '';
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export const AuditLogView: React.FC = () => {
  const [activeTab, setActiveTab] = useState<'system' | 'attendance'>('system');
  const [systemLogs, setSystemLogs] = useState<AuditLogItem[]>(() => storageService.getAuditLogs());
  const [attendanceLogs, setAttendanceLogs] = useState<AttendanceAuditLogItem[]>([]);
  const [loadingAttendance, setLoadingAttendance] = useState<boolean>(false);
  const [attendanceError, setAttendanceError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [moduleFilter, setModuleFilter] = useState<string>('ALL');
  const [actionTypeFilter, setActionTypeFilter] = useState<string>('ALL');
  const [inspectLog, setInspectLog] = useState<AuditLogItem | null>(null);

  useEffect(() => {
    const unsub = storageService.subscribe(() => {
      setSystemLogs(storageService.getAuditLogs());
    });
    return () => unsub();
  }, []);

  const loadAttendanceLogs = async () => {
    setLoadingAttendance(true);
    setAttendanceError(null);
    try {
      const items = await attendanceService.fetchAuditLogs(200);
      setAttendanceLogs(Array.isArray(items) ? items : []);
    } catch (err) {
      setAttendanceError(err instanceof Error ? err.message : 'Không thể tải nhật ký chấm công.');
    } finally {
      setLoadingAttendance(false);
    }
  };

  useEffect(() => {
    if (activeTab === 'attendance' && attendanceLogs.length === 0 && !loadingAttendance) {
      void loadAttendanceLogs();
    }
  }, [activeTab]);

  const systemModules = useMemo(
    () => Array.from(new Set(systemLogs.map((l) => l.module).filter(Boolean))).sort(),
    [systemLogs]
  );

  const attendanceActionTypes = useMemo(
    () => Array.from(new Set(attendanceLogs.map((l) => l.actionType).filter(Boolean))).sort(),
    [attendanceLogs]
  );

  const filteredSystemLogs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return systemLogs.filter((log) => {
      if (moduleFilter !== 'ALL' && log.module !== moduleFilter) return false;
      if (!q) return true;
      return [log.userName, log.userEmail, log.action, log.module, log.device, log.timestamp]
        .some((v) => String(v || '').toLowerCase().includes(q));
    });
  }, [systemLogs, moduleFilter, searchQuery]);

  const filteredAttendanceLogs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return attendanceLogs.filter((log) => {
      if (actionTypeFilter !== 'ALL' && log.actionType !== actionTypeFilter) return false;
      if (!q) return true;
      return [
        log.actorName,
        log.targetUserName,
        log.actionType,
        log.targetDate,
        log.previousValue,
        log.newValue,
        log.detail,
        log.createdAt,
      ].some((v) => String(v || '').toLowerCase().includes(q));
    });
  }, [attendanceLogs, actionTypeFilter, searchQuery]);

  return (
    <div className="space-y-4 w-full pb-8 animate-in fade-in duration-200">
      {/* Header & Tabs */}
      <div className="bg-white dark:bg-slate-900 rounded-xl p-4 border border-[#DFE7F0] dark:border-slate-800 shadow-xs space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-bold text-[#263445] dark:text-slate-100 flex items-center">
              <History className="w-5 h-5 text-[#1976D2] mr-2" /> Lịch sử Nhật ký Hệ thống (Audit Trail Log)
            </h3>
            <p className="text-xs text-[#718096] dark:text-slate-400 mt-0.5">
              Truy vết minh bạch thao tác chung toàn hệ thống và nhật ký chỉnh sửa Chấm công – Phép năm
            </p>
          </div>

          <div className="flex items-center gap-1.5 bg-[#F4F7FB] dark:bg-slate-800 p-1 rounded-lg border border-[#DFE7F0] dark:border-slate-700 self-start sm:self-auto">
            <button
              type="button"
              onClick={() => setActiveTab('system')}
              className={`px-3 py-1.5 rounded-md text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
                activeTab === 'system'
                  ? 'bg-[#1976D2] text-white shadow-xs'
                  : 'text-[#718096] dark:text-slate-300 hover:text-[#263445]'
              }`}
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>Nhật ký Hệ thống ({systemLogs.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('attendance')}
              className={`px-3 py-1.5 rounded-md text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
                activeTab === 'attendance'
                  ? 'bg-[#1976D2] text-white shadow-xs'
                  : 'text-[#718096] dark:text-slate-300 hover:text-[#263445]'
              }`}
            >
              <CalendarCheck2 className="w-3.5 h-3.5" />
              <span>Chấm công &amp; Phép năm ({attendanceLogs.length})</span>
            </button>
          </div>
        </div>

        {/* Search & Filters */}
        <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-[#718096] absolute left-3 top-2.5" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={
                activeTab === 'system'
                  ? 'Tìm theo người thực hiện, hành động, module...'
                  : 'Tìm theo người thao tác, nhân sự, ngày công, giá trị cũ/mới...'
              }
              className="w-full pl-9 pr-3 py-2 bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 rounded-lg text-xs text-[#263445] dark:text-slate-100 focus:outline-hidden focus:border-[#1976D2]"
            />
          </div>

          {activeTab === 'system' ? (
            <select
              value={moduleFilter}
              onChange={(e) => setModuleFilter(e.target.value)}
              className="px-3 py-2 bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 rounded-lg text-xs font-semibold text-[#263445] dark:text-slate-200"
            >
              <option value="ALL">Tất cả Module ({systemLogs.length})</option>
              {systemModules.map((mod) => (
                <option key={mod} value={mod}>
                  {mod}
                </option>
              ))}
            </select>
          ) : (
            <div className="flex items-center gap-2">
              <select
                value={actionTypeFilter}
                onChange={(e) => setActionTypeFilter(e.target.value)}
                className="px-3 py-2 bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 rounded-lg text-xs font-semibold text-[#263445] dark:text-slate-200"
              >
                <option value="ALL">Tất cả loại thao tác ({attendanceLogs.length})</option>
                {attendanceActionTypes.map((at) => (
                  <option key={at} value={at}>
                    {at}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => void loadAttendanceLogs()}
                disabled={loadingAttendance}
                className="px-3 py-2 bg-[#F4F7FB] hover:bg-[#EAF4FF] dark:bg-slate-800 text-[#155A9C] dark:text-sky-300 border border-[#DFE7F0] dark:border-slate-700 rounded-lg text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingAttendance ? 'animate-spin' : ''}`} />
                <span>Tải lại</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* TAB 1: SYSTEM AUDIT LOGS */}
      {activeTab === 'system' && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-[#DFE7F0] dark:border-slate-800 shadow-xs overflow-hidden">
          {/* Mobile System Audit Cards (<768px) */}
          <div className="md:hidden divide-y divide-[#DFE7F0] dark:divide-slate-800">
            {filteredSystemLogs.length === 0 ? (
              <div className="p-8 text-center text-xs text-[#718096]">
                Chưa có bản ghi nhật ký nào khớp điều kiện lọc.
              </div>
            ) : (
              filteredSystemLogs.map((log, idx) => (
                <div key={`msys-${log.id}-${idx}`} className="p-3.5 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-bold text-sm text-[#263445] dark:text-slate-100">{log.userName}</div>
                      <div className="text-[11px] text-[#718096] truncate">
                        {log.userEmail} ({log.userRole})
                      </div>
                    </div>
                    <span className="px-2 py-0.5 bg-[#EAF4FF] dark:bg-slate-800 text-[#155A9C] dark:text-slate-300 font-bold text-[10px] rounded-md border border-[#1976D2]/20 dark:border-slate-700 shrink-0">
                      {log.module}
                    </span>
                  </div>
                  <div className="text-xs font-semibold text-[#1976D2] dark:text-blue-400">{log.action}</div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#718096] pt-1">
                    <div>
                      <span className="font-mono">{log.timestamp}</span> · <span>{log.ipAddress}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setInspectLog(log)}
                      className="min-h-[38px] px-3 py-1.5 bg-[#F4F7FB] hover:bg-[#EAF4FF] dark:bg-slate-800 text-[#155A9C] dark:text-slate-200 border border-[#DFE7F0] dark:border-slate-700 rounded-lg text-xs font-semibold cursor-pointer"
                    >
                      So sánh Data
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-left text-xs text-[#263445] dark:text-slate-200">
              <thead className="bg-[#F4F7FB] dark:bg-slate-800 text-[#718096] font-bold uppercase text-[10px] border-b border-[#DFE7F0] dark:border-slate-800">
                <tr>
                  <th className="p-3">Thời gian</th>
                  <th className="p-3">Người thực hiện</th>
                  <th className="p-3">Hành động</th>
                  <th className="p-3">Module</th>
                  <th className="p-3">IP &amp; Thiết bị</th>
                  <th className="p-3 text-right">Chi tiết</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DFE7F0] dark:divide-slate-800">
                {filteredSystemLogs.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="p-8 text-center text-[#718096]">
                      Chưa có bản ghi nhật ký nào khớp điều kiện lọc.
                    </td>
                  </tr>
                ) : (
                  filteredSystemLogs.map((log, idx) => (
                    <tr key={`${log.id}-${idx}`} className="hover:bg-[#EAF4FF]/40 dark:hover:bg-slate-800/40 transition-colors">
                      <td className="p-3 font-mono text-[#718096] whitespace-nowrap">{log.timestamp}</td>
                      <td className="p-3">
                        <div className="font-bold text-[#263445] dark:text-slate-100">{log.userName}</div>
                        <div className="text-[10px] text-[#718096]">
                          {log.userEmail} ({log.userRole})
                        </div>
                      </td>
                      <td className="p-3 font-semibold text-[#1976D2] dark:text-blue-400">{log.action}</td>
                      <td className="p-3">
                        <span className="px-2 py-0.5 bg-[#EAF4FF] dark:bg-slate-800 text-[#155A9C] dark:text-slate-300 font-bold rounded-md border border-[#1976D2]/20 dark:border-slate-700">
                          {log.module}
                        </span>
                      </td>
                      <td className="p-3 text-[#718096] text-[11px]">
                        <div>{log.ipAddress}</div>
                        <div className="text-[10px] truncate max-w-[150px]">{log.device}</div>
                      </td>
                      <td className="p-3 text-right">
                        <button
                          type="button"
                          onClick={() => setInspectLog(log)}
                          className="px-2.5 py-1 bg-[#F4F7FB] hover:bg-[#EAF4FF] dark:bg-slate-800 dark:hover:bg-slate-700 text-[#155A9C] dark:text-slate-200 border border-[#DFE7F0] dark:border-slate-700 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
                        >
                          So sánh Data
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 2: ATTENDANCE & LEAVE AUDIT LOGS */}
      {activeTab === 'attendance' && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-[#DFE7F0] dark:border-slate-800 shadow-xs overflow-hidden">
          {attendanceError ? (
            <div className="p-6 text-center text-xs text-rose-600 dark:text-rose-400 font-semibold">
              {attendanceError}
            </div>
          ) : loadingAttendance ? (
            <div className="p-8 text-center text-xs text-[#718096]">
              <RefreshCw className="w-5 h-5 text-[#1976D2] animate-spin mx-auto mb-2" />
              Đang tải nhật ký Chấm công &amp; Phép năm...
            </div>
          ) : (
            <>
            {/* Mobile Attendance Audit Cards (<768px) */}
            <div className="md:hidden divide-y divide-[#DFE7F0] dark:divide-slate-800">
              {filteredAttendanceLogs.length === 0 ? (
                <div className="p-8 text-center text-xs text-[#718096]">
                  Chưa có bản ghi nhật ký chấm công nào khớp điều kiện lọc.
                </div>
              ) : (
                filteredAttendanceLogs.map((log, idx) => (
                  <div key={`matt-${log.id}-${idx}`} className="p-3.5 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="font-bold text-sm text-[#263445] dark:text-slate-100">{log.actorName}</div>
                        <div className="text-[11px] font-mono text-[#718096]">{log.createdAt}</div>
                      </div>
                      <span className="px-2 py-0.5 bg-[#EAF4FF] dark:bg-slate-800 text-[#155A9C] dark:text-sky-300 font-bold text-[10px] rounded border border-[#1976D2]/20 dark:border-slate-700 shrink-0">
                        {log.actionType}
                      </span>
                    </div>
                    <div className="text-xs text-[#263445] dark:text-slate-200">
                      <span className="text-[#718096]">Nhân sự: </span>
                      <strong>{log.targetUserName || '—'}</strong>
                      {log.targetDate && <span className="ml-1.5 font-mono text-[11px] text-[#718096]">({log.targetDate})</span>}
                    </div>
                    {(log.previousValue || log.newValue) && (
                      <div className="font-mono text-[11px] bg-[#F4F7FB] dark:bg-slate-800/60 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0]/70 dark:border-slate-700">
                        <span className="text-rose-500">{log.previousValue || '∅'}</span>
                        {' → '}
                        <span className="text-emerald-600 dark:text-emerald-400 font-bold">
                          {log.newValue || '∅'}
                        </span>
                      </div>
                    )}
                    {log.detail && (
                      <p className="text-[11px] text-[#718096] leading-relaxed">{log.detail}</p>
                    )}
                  </div>
                ))
              )}
            </div>

            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left text-xs text-[#263445] dark:text-slate-200">
                <thead className="bg-[#F4F7FB] dark:bg-slate-800 text-[#718096] font-bold uppercase text-[10px] border-b border-[#DFE7F0] dark:border-slate-800">
                  <tr>
                    <th className="p-3">Thời gian</th>
                    <th className="p-3">Người thao tác</th>
                    <th className="p-3">Loại thao tác</th>
                    <th className="p-3">Nhân sự / Ngày</th>
                    <th className="p-3">Thay đổi (Cũ → Mới)</th>
                    <th className="p-3">Ghi chú</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#DFE7F0] dark:divide-slate-800">
                  {filteredAttendanceLogs.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="p-8 text-center text-[#718096]">
                        Chưa có bản ghi nhật ký chấm công nào khớp điều kiện lọc.
                      </td>
                    </tr>
                  ) : (
                    filteredAttendanceLogs.map((log, idx) => (
                      <tr key={`${log.id}-${idx}`} className="hover:bg-[#EAF4FF]/40 dark:hover:bg-slate-800/40 transition-colors">
                        <td className="p-3 font-mono text-[#718096] whitespace-nowrap">{log.createdAt}</td>
                        <td className="p-3 font-bold text-[#263445] dark:text-slate-100">{log.actorName}</td>
                        <td className="p-3">
                          <span className="px-2 py-0.5 bg-[#EAF4FF] dark:bg-slate-800 text-[#155A9C] dark:text-sky-300 font-bold rounded border border-[#1976D2]/20 dark:border-slate-700">
                            {log.actionType}
                          </span>
                        </td>
                        <td className="p-3">
                          <div className="font-semibold">{log.targetUserName || '—'}</div>
                          {log.targetDate && (
                            <div className="text-[10px] text-[#718096] font-mono">{log.targetDate}</div>
                          )}
                        </td>
                        <td className="p-3 font-mono text-[11px]">
                          {log.previousValue || log.newValue ? (
                            <span>
                              <span className="text-rose-500">{log.previousValue || '∅'}</span>
                              {' → '}
                              <span className="text-emerald-600 dark:text-emerald-400 font-bold">
                                {log.newValue || '∅'}
                              </span>
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="p-3 text-[#718096] max-w-xs truncate" title={log.detail || ''}>
                          {log.detail || '—'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            </>
          )}
        </div>
      )}

      {/* JSON DIFF INSPECTOR MODAL */}
      {inspectLog && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-150">
          <div className="bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-xl shadow-2xl border border-[#DFE7F0] dark:border-slate-800 max-w-2xl w-full max-h-[92dvh] overflow-y-auto p-4 sm:p-5 space-y-4 pb-safe sm:pb-5">
            <div className="flex items-center justify-between border-b border-[#DFE7F0] dark:border-slate-800 pb-3">
              <h3 className="text-base font-bold text-[#263445] dark:text-slate-100">Chi tiết Audit Diff: {inspectLog.action}</h3>
              <button type="button" onClick={() => setInspectLog(null)} aria-label="Đóng" className="min-w-[40px] min-h-[40px] sm:min-w-0 sm:min-h-0 flex items-center justify-center text-[#718096] hover:text-[#263445] p-1.5 rounded-lg hover:bg-[#F4F7FB]">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs font-mono">
              <div className="bg-slate-950 text-slate-300 p-4 rounded-lg space-y-1">
                <span className="text-rose-400 font-bold uppercase text-[10px]">Dữ liệu cũ (Old Data):</span>
                <pre className="overflow-x-auto whitespace-pre-wrap text-[11px] mt-2">
                  {inspectLog.oldData ? safeFormatAuditPayload(inspectLog.oldData) : 'Không có (Tạo mới)'}
                </pre>
              </div>

              <div className="bg-slate-950 text-slate-300 p-4 rounded-lg space-y-1">
                <span className="text-emerald-400 font-bold uppercase text-[10px]">Dữ liệu mới (New Data):</span>
                <pre className="overflow-x-auto whitespace-pre-wrap text-[11px] mt-2">
                  {inspectLog.newData ? safeFormatAuditPayload(inspectLog.newData) : 'Không có (Đã xóa)'}
                </pre>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
