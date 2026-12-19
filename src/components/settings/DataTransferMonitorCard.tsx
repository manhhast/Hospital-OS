import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Database,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  TrendingDown,
  HardDriveDownload,
  Zap,
} from 'lucide-react';
import { postgresSyncService } from '../../services/postgresSyncService';

interface EndpointStat {
  routeKey: string;
  module: string;
  requests: number;
  rawBytes: number;
  wireBytes: number;
  maxResponseBytes: number;
  cacheHits: number;
  dbMisses: number;
  errors: number;
  lastSeenAtMs: number;
}

interface PeriodBucket {
  key: string;
  requests: number;
  rawBytes: number;
  wireBytes: number;
  dbEstimatedReadBytes: number;
}

interface DbOpStat {
  operation: string;
  queries: number;
  cacheHits: number;
  estimatedBytesRead: number;
  rowsReturned: number;
}

interface TransferSnapshot {
  startedAtMs: number;
  capturedAtMs: number;
  uptimeSeconds: number;
  disclaimer: string;
  totals: {
    httpRequests: number;
    rawResponseBytes: number;
    wireResponseBytes: number;
    savedByGzipBytes: number;
    gzipSavingsPercent: number;
    pollingRequests: number;
    pollingZeroDbHits: number;
    stateFullLoads: number;
    state304Hits: number;
    fileDownloadBytes: number;
    reportBytes: number;
    syncDeltaBytes: number;
    dbQueriesExecuted: number;
    dbCacheHits: number;
    dbCacheHitRatePercent: number;
    dbEstimatedReadBytes: number;
    dbEstimatedSavedBytes: number;
  };
  topEndpointsByBytes: EndpointStat[];
  topEndpointsByCount: EndpointStat[];
  byModule: Array<{
    module: string;
    requests: number;
    rawBytes: number;
    wireBytes: number;
    cacheHits: number;
  }>;
  byDbOperation: DbOpStat[];
  byDay: PeriodBucket[];
  byMonth: PeriodBucket[];
}

function formatBytes(bytes: number): string {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(3)} GB`;
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}g ${m}p`;
  if (m > 0) return `${m}p ${s % 60}s`;
  return `${s}s`;
}

export const DataTransferMonitorCard: React.FC = () => {
  const [stats, setStats] = useState<TransferSnapshot | null>(null);
  const [hasDb, setHasDb] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeSubTab, setActiveSubTab] = useState<'endpoints' | 'modules' | 'db' | 'periods'>('endpoints');

  const fetchStats = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/admin/data-transfer-stats', {
        headers: postgresSyncService.getAuthHeaders(),
        credentials: 'include',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        setError(data?.error || 'Không thể tải thống kê lưu lượng (yêu cầu quyền Admin).');
        return;
      }
      setHasDb(Boolean(data.hasDatabaseUrl));
      setStats(data.stats as TransferSnapshot);
    } catch {
      setError('Không thể kết nối máy chủ để đọc số liệu lưu lượng.');
    } finally {
      setLoading(false);
    }
  }, []);

  const handleReset = useCallback(async () => {
    setResetting(true);
    setError(null);
    try {
      const res = await fetch('/api/admin/data-transfer-stats/reset', {
        method: 'POST',
        headers: postgresSyncService.getAuthHeaders(),
        credentials: 'include',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        setError(data?.error || 'Không thể đặt lại bộ đếm thống kê.');
        return;
      }
      setStats(data.stats as TransferSnapshot);
      setConfirmReset(false);
    } catch {
      setError('Lỗi kết nối khi đặt lại bộ đếm.');
    } finally {
      setResetting(false);
    }
  }, []);

  useEffect(() => {
    void fetchStats();
  }, [fetchStats]);

  const pollingZeroPct =
    stats && stats.totals.pollingRequests > 0
      ? Math.round((stats.totals.pollingZeroDbHits / stats.totals.pollingRequests) * 1000) / 10
      : 0;

  return (
    <div className="bg-white dark:bg-slate-900 rounded-xl p-5 border border-[#DFE7F0] dark:border-slate-800 shadow-xs space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#DFE7F0] dark:border-slate-800 pb-3">
        <div className="flex items-center gap-2">
          <Activity className="w-4 h-4 text-[#1976D2] dark:text-sky-400 shrink-0" />
          <h3 className="text-sm font-bold text-[#263445] dark:text-slate-100">
            Giám Sát Lưu Lượng &amp; Bộ Đệm (Chỉ Admin)
          </h3>
          {stats && (
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 tabular-nums">
              · Phiên đo: {formatDuration(stats.uptimeSeconds)}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void fetchStats()}
            disabled={loading}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 hover:bg-slate-100 dark:bg-slate-800 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 transition-colors disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            <span>Làm mới</span>
          </button>
          {!confirmReset ? (
            <button
              type="button"
              onClick={() => setConfirmReset(true)}
              disabled={resetting || !stats}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white hover:bg-rose-50 dark:bg-slate-900 dark:hover:bg-rose-950/30 text-[11px] font-semibold text-slate-600 hover:text-rose-700 dark:text-slate-300 dark:hover:text-rose-300 transition-colors disabled:opacity-50 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Đặt lại</span>
            </button>
          ) : (
            <div className="inline-flex items-center gap-1">
              <button
                type="button"
                onClick={() => void handleReset()}
                disabled={resetting}
                className="px-2 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-bold cursor-pointer disabled:opacity-50"
              >
                {resetting ? 'Đang xóa...' : 'Xác nhận đặt lại'}
              </button>
              <button
                type="button"
                onClick={() => setConfirmReset(false)}
                className="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-semibold text-slate-600 dark:text-slate-300 cursor-pointer"
              >
                Hủy
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Explicit disclaimer distinguishing app-measured bytes from Neon Console Egress */}
      <div className="p-3 rounded-lg bg-amber-50/80 dark:bg-amber-950/25 border border-amber-200/80 dark:border-amber-800/60 flex items-start gap-2 text-[11.5px] text-amber-900 dark:text-amber-200 leading-relaxed">
        <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
        <span>
          <strong>Lưu ý đối chiếu:</strong> Số liệu dưới đây là <strong>ước lượng tại tầng ứng dụng</strong> (lưu nhẹ trong bộ nhớ server), <strong>KHÔNG phải</strong> hóa đơn Data Transfer/Egress chính thức của Neon. Hãy đối chiếu thêm tại <em>Neon Console → Usage → Public network transfer</em>.
          {hasDb === false && ' (Môi trường hiện tại chưa nối DATABASE_URL trực tiếp.)'}
        </span>
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300">
          {error}
        </div>
      )}

      {stats && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/80">
              <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1">
                <HardDriveDownload className="w-3.5 h-3.5 text-[#1976D2]" />
                Phản hồi qua mạng (Gzip)
              </div>
              <div className="text-base font-bold text-[#263445] dark:text-slate-100 mt-1 tabular-nums">
                {formatBytes(stats.totals.wireResponseBytes)}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                Gốc: {formatBytes(stats.totals.rawResponseBytes)} ({stats.totals.httpRequests} req)
              </div>
            </div>

            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/80">
              <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1">
                <TrendingDown className="w-3.5 h-3.5 text-emerald-600" />
                Tiết kiệm nhờ nén Gzip
              </div>
              <div className="text-base font-bold text-emerald-700 dark:text-emerald-400 mt-1 tabular-nums">
                {stats.totals.gzipSavingsPercent}%
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                Giảm {formatBytes(stats.totals.savedByGzipBytes)}
              </div>
            </div>

            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/80">
              <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1">
                <Database className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                Tỷ lệ trúng bộ đệm DB
              </div>
              <div className="text-base font-bold text-indigo-700 dark:text-indigo-300 mt-1 tabular-nums">
                {stats.totals.dbCacheHitRatePercent}%
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                Hit: {stats.totals.dbCacheHits} · Query: {stats.totals.dbQueriesExecuted}
              </div>
            </div>

            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/80">
              <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1">
                <Zap className="w-3.5 h-3.5 text-amber-600" />
                Polling không chạm DB
              </div>
              <div className="text-base font-bold text-[#263445] dark:text-slate-100 mt-1 tabular-nums">
                {pollingZeroPct}%
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                {stats.totals.pollingZeroDbHits}/{stats.totals.pollingRequests} poll · 304: {stats.totals.state304Hits}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap gap-2 text-[11px] text-slate-600 dark:text-slate-400 bg-[#F4F7FB] dark:bg-slate-800/40 rounded-lg px-3 py-2 border border-[#DFE7F0] dark:border-slate-800 tabular-nums">
            <span>Tải trạng thái đầy đủ: <strong className="text-slate-800 dark:text-slate-200">{stats.totals.stateFullLoads}</strong></span>
            <span>·</span>
            <span>Báo cáo: <strong className="text-slate-800 dark:text-slate-200">{formatBytes(stats.totals.reportBytes)}</strong></span>
            <span>·</span>
            <span>Delta đồng bộ: <strong className="text-slate-800 dark:text-slate-200">{formatBytes(stats.totals.syncDeltaBytes)}</strong></span>
            <span>·</span>
            <span>Tệp đính kèm: <strong className="text-slate-800 dark:text-slate-200">{formatBytes(stats.totals.fileDownloadBytes)}</strong></span>
            <span>·</span>
            <span>Ước lượng đọc DB: <strong className="text-slate-800 dark:text-slate-200">{formatBytes(stats.totals.dbEstimatedReadBytes)}</strong> (tiết kiệm {formatBytes(stats.totals.dbEstimatedSavedBytes)})</span>
          </div>

          {/* Sub-tabs */}
          <div className="flex flex-wrap gap-1.5 border-b border-slate-200 dark:border-slate-800 pb-2 text-xs">
            {[
              { id: 'endpoints' as const, label: 'Top API' },
              { id: 'modules' as const, label: 'Theo phân hệ' },
              { id: 'db' as const, label: 'Theo thao tác DB' },
              { id: 'periods' as const, label: 'Theo ngày / tháng' },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveSubTab(tab.id)}
                className={`px-3 py-1 rounded-lg font-semibold transition-colors cursor-pointer ${
                  activeSubTab === tab.id
                    ? 'bg-[#EAF4FF] text-[#155A9C] dark:bg-sky-950/70 dark:text-sky-300'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="overflow-x-auto">
            {activeSubTab === 'endpoints' && (
              <table className="w-full text-left text-[11.5px] border-collapse">
                <thead>
                  <tr className="text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                    <th className="py-2 pr-3 font-semibold">Endpoint</th>
                    <th className="py-2 px-2 font-semibold">Phân hệ</th>
                    <th className="py-2 px-2 text-right font-semibold">Số req</th>
                    <th className="py-2 px-2 text-right font-semibold">Gốc</th>
                    <th className="py-2 px-2 text-right font-semibold">Qua mạng</th>
                    <th className="py-2 pl-2 text-right font-semibold">Cache Hit</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 tabular-nums">
                  {stats.topEndpointsByBytes.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-4 text-center text-slate-400">
                        Chưa có lưu lượng API được ghi nhận trong phiên này.
                      </td>
                    </tr>
                  ) : (
                    stats.topEndpointsByBytes.map((ep) => (
                      <tr key={ep.routeKey} className="text-slate-700 dark:text-slate-300">
                        <td className="py-2 pr-3 font-mono text-[11px]">{ep.routeKey}</td>
                        <td className="py-2 px-2">{ep.module}</td>
                        <td className="py-2 px-2 text-right">{ep.requests}</td>
                        <td className="py-2 px-2 text-right">{formatBytes(ep.rawBytes)}</td>
                        <td className="py-2 px-2 text-right font-semibold">{formatBytes(ep.wireBytes)}</td>
                        <td className="py-2 pl-2 text-right text-emerald-700 dark:text-emerald-400">{ep.cacheHits}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}

            {activeSubTab === 'modules' && (
              <table className="w-full text-left text-[11.5px] border-collapse">
                <thead>
                  <tr className="text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                    <th className="py-2 pr-3 font-semibold">Phân hệ</th>
                    <th className="py-2 px-2 text-right font-semibold">Số req</th>
                    <th className="py-2 px-2 text-right font-semibold">Gốc</th>
                    <th className="py-2 px-2 text-right font-semibold">Qua mạng</th>
                    <th className="py-2 pl-2 text-right font-semibold">Cache Hit</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 tabular-nums">
                  {stats.byModule.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-4 text-center text-slate-400">
                        Chưa có dữ liệu phân hệ.
                      </td>
                    </tr>
                  ) : (
                    stats.byModule.map((m) => (
                      <tr key={m.module} className="text-slate-700 dark:text-slate-300">
                        <td className="py-2 pr-3 font-medium">{m.module}</td>
                        <td className="py-2 px-2 text-right">{m.requests}</td>
                        <td className="py-2 px-2 text-right">{formatBytes(m.rawBytes)}</td>
                        <td className="py-2 px-2 text-right font-semibold">{formatBytes(m.wireBytes)}</td>
                        <td className="py-2 pl-2 text-right text-emerald-700 dark:text-emerald-400">{m.cacheHits}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}

            {activeSubTab === 'db' && (
              <table className="w-full text-left text-[11.5px] border-collapse">
                <thead>
                  <tr className="text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                    <th className="py-2 pr-3 font-semibold">Thao tác DB</th>
                    <th className="py-2 px-2 text-right font-semibold">Truy vấn thật</th>
                    <th className="py-2 px-2 text-right font-semibold">Cache Hit</th>
                    <th className="py-2 px-2 text-right font-semibold">Dòng trả về</th>
                    <th className="py-2 pl-2 text-right font-semibold">Ước lượng đọc</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 tabular-nums">
                  {stats.byDbOperation.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-4 text-center text-slate-400">
                        Chưa có thao tác đọc PostgreSQL được ghi nhận.
                      </td>
                    </tr>
                  ) : (
                    stats.byDbOperation.map((op) => (
                      <tr key={op.operation} className="text-slate-700 dark:text-slate-300">
                        <td className="py-2 pr-3 font-mono text-[11px]">{op.operation}</td>
                        <td className="py-2 px-2 text-right">{op.queries}</td>
                        <td className="py-2 px-2 text-right text-emerald-700 dark:text-emerald-400">{op.cacheHits}</td>
                        <td className="py-2 px-2 text-right">{op.rowsReturned}</td>
                        <td className="py-2 pl-2 text-right font-semibold">{formatBytes(op.estimatedBytesRead)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}

            {activeSubTab === 'periods' && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <div className="text-[11px] font-bold text-slate-600 dark:text-slate-400 mb-1.5">Theo ngày (gần nhất)</div>
                  <table className="w-full text-left text-[11.5px] border-collapse">
                    <thead>
                      <tr className="text-slate-500 border-b border-slate-200 dark:border-slate-800">
                        <th className="py-1.5 pr-2 font-semibold">Ngày</th>
                        <th className="py-1.5 px-2 text-right font-semibold">Req</th>
                        <th className="py-1.5 px-2 text-right font-semibold">Mạng</th>
                        <th className="py-1.5 pl-2 text-right font-semibold">Đọc DB</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 tabular-nums">
                      {stats.byDay.length === 0 ? (
                        <tr>
                          <td colSpan={4} className="py-3 text-center text-slate-400">Chưa có dữ liệu</td>
                        </tr>
                      ) : (
                        stats.byDay.map((d) => (
                          <tr key={d.key}>
                            <td className="py-1.5 pr-2 font-mono">{d.key}</td>
                            <td className="py-1.5 px-2 text-right">{d.requests}</td>
                            <td className="py-1.5 px-2 text-right font-semibold">{formatBytes(d.wireBytes)}</td>
                            <td className="py-1.5 pl-2 text-right">{formatBytes(d.dbEstimatedReadBytes)}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
                <div>
                  <div className="text-[11px] font-bold text-slate-600 dark:text-slate-400 mb-1.5">Theo tháng</div>
                  <table className="w-full text-left text-[11.5px] border-collapse">
                    <thead>
                      <tr className="text-slate-500 border-b border-slate-200 dark:border-slate-800">
                        <th className="py-1.5 pr-2 font-semibold">Tháng</th>
                        <th className="py-1.5 px-2 text-right font-semibold">Req</th>
                        <th className="py-1.5 px-2 text-right font-semibold">Mạng</th>
                        <th className="py-1.5 pl-2 text-right font-semibold">Đọc DB</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 tabular-nums">
                      {stats.byMonth.length === 0 ? (
                        <tr>
                          <td colSpan={4} className="py-3 text-center text-slate-400">Chưa có dữ liệu</td>
                        </tr>
                      ) : (
                        stats.byMonth.map((m) => (
                          <tr key={m.key}>
                            <td className="py-1.5 pr-2 font-mono">{m.key}</td>
                            <td className="py-1.5 px-2 text-right">{m.requests}</td>
                            <td className="py-1.5 px-2 text-right font-semibold">{formatBytes(m.wireBytes)}</td>
                            <td className="py-1.5 pl-2 text-right">{formatBytes(m.dbEstimatedReadBytes)}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
