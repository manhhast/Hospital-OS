import zlib from "zlib";
import type { Request, Response, NextFunction } from "express";

export interface EndpointTransferStat {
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

export interface PeriodTransferBucket {
  key: string;
  requests: number;
  rawBytes: number;
  wireBytes: number;
  dbEstimatedReadBytes: number;
}

export interface DbQueryTransferStat {
  operation: string;
  queries: number;
  cacheHits: number;
  estimatedBytesRead: number;
  rowsReturned: number;
}

export interface DataTransferStatsSnapshot {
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
  topEndpointsByBytes: EndpointTransferStat[];
  topEndpointsByCount: EndpointTransferStat[];
  byModule: Array<{
    module: string;
    requests: number;
    rawBytes: number;
    wireBytes: number;
    cacheHits: number;
  }>;
  byDbOperation: DbQueryTransferStat[];
  byDay: PeriodTransferBucket[];
  byMonth: PeriodTransferBucket[];
}

function normalizeRouteKey(rawPath: string): string {
  const clean = (rawPath || "/").split("?")[0];
  return clean
    .replace(/\/[0-9]{4}_m[0-9]{2}(?=\/|$)/g, "/:archiveKey")
    .replace(/\/(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=\/|$)/gi, "/:uuid")
    .replace(/\/[A-Za-z0-9_-]{20,}(?=\/|$)/g, "/:id")
    .replace(/\/[0-9]+(?=\/|$)/g, "/:num")
    .replace(/^\/api\/files\/[^/]+$/, "/api/files/:id")
    .replace(/^\/api\/db\/bucket\/[^/]+$/, "/api/db/bucket/:bucketKey")
    .replace(/^\/api\/db\/report-archive\/[^/]+$/, "/api/db/report-archive/:archiveKey")
    .replace(/^\/api\/v2\/preferences\/[^/]+$/, "/api/v2/preferences/:prefKey")
    .replace(/^\/api\/ai\/memories\/[^/]+$/, "/api/ai/memories/:id")
    .replace(/^\/api\/attendance\/leave-requests\/[^/]+\/status$/, "/api/attendance/leave-requests/:id/status")
    .replace(/^\/api\/attendance\/leave-requests\/[^/]+$/, "/api/attendance/leave-requests/:id");
}

function classifyModule(routeKey: string): string {
  if (routeKey.startsWith("/api/v2/changes") || routeKey.startsWith("/api/db/changes")) return "Đồng bộ tăng dần";
  if (routeKey.startsWith("/api/db/state") || routeKey.startsWith("/api/db/stream")) return "Tải trạng thái / Live Sync";
  if (routeKey.startsWith("/api/db/report-archive") || routeKey.startsWith("/api/v2/reports")) return "Báo cáo tháng";
  if (routeKey.startsWith("/api/files/")) return "Tệp đính kèm";
  if (routeKey.startsWith("/api/attendance/")) return "Chấm công & Phép năm";
  if (routeKey.startsWith("/api/weekly-roster/")) return "Lịch tuần CLS";
  if (routeKey.startsWith("/api/leave-sheet/")) return "Đồng bộ Lịch nghỉ";
  if (routeKey.startsWith("/api/alerts/")) return "Cảnh báo định kỳ";
  if (routeKey.startsWith("/api/telegram/")) return "Telegram Bot";
  if (routeKey.startsWith("/api/ai/")) return "Trợ lý AI & Memory";
  if (routeKey.startsWith("/api/auth/")) return "Xác thực & Phiên";
  if (routeKey.startsWith("/api/admin/")) return "Quản trị hệ thống";
  if (routeKey.startsWith("/api/db/") || routeKey.startsWith("/api/v2/")) return "Dữ liệu cốt lõi";
  return "Khác";
}

function getDateKeys(nowMs: number): { dayKey: string; monthKey: string } {
  const vnDate = new Date(nowMs + 7 * 60 * 60 * 1000);
  const iso = vnDate.toISOString();
  return {
    dayKey: iso.slice(0, 10),
    monthKey: iso.slice(0, 7),
  };
}

class DataTransferMonitor {
  private startedAtMs = Date.now();
  private endpoints = new Map<string, EndpointTransferStat>();
  private dbOps = new Map<string, DbQueryTransferStat>();
  private byDay = new Map<string, PeriodTransferBucket>();
  private byMonth = new Map<string, PeriodTransferBucket>();

  private httpRequests = 0;
  private rawResponseBytes = 0;
  private wireResponseBytes = 0;
  private pollingRequests = 0;
  private pollingZeroDbHits = 0;
  private stateFullLoads = 0;
  private state304Hits = 0;
  private fileDownloadBytes = 0;
  private reportBytes = 0;
  private syncDeltaBytes = 0;
  private dbQueriesExecuted = 0;
  private dbCacheHits = 0;
  private dbEstimatedReadBytes = 0;
  private dbEstimatedSavedBytes = 0;

  private readonly maxEndpoints = 120;
  private readonly maxDays = 31;
  private readonly maxMonths = 12;

  public recordHttpRequest(params: {
    path: string;
    statusCode: number;
    rawBytes: number;
    wireBytes: number;
    cacheHit?: boolean;
    zeroDb?: boolean;
  }): void {
    const nowMs = Date.now();
    const routeKey = normalizeRouteKey(params.path);
    if (routeKey === "/api/admin/data-transfer-stats" || routeKey === "/api/admin/data-transfer-stats/reset") {
      return;
    }

    const module = classifyModule(routeKey);
    const raw = Math.max(0, Math.round(params.rawBytes));
    const wire = Math.max(0, Math.round(params.wireBytes));

    this.httpRequests += 1;
    this.rawResponseBytes += raw;
    this.wireResponseBytes += wire;

    if (routeKey === "/api/v2/changes" || routeKey === "/api/db/changes") {
      this.pollingRequests += 1;
      this.syncDeltaBytes += wire;
      if (params.zeroDb) this.pollingZeroDbHits += 1;
    } else if (routeKey === "/api/db/state") {
      if (params.statusCode === 304) this.state304Hits += 1;
      else this.stateFullLoads += 1;
    } else if (routeKey === "/api/files/:id") {
      this.fileDownloadBytes += wire;
    } else if (
      routeKey.startsWith("/api/db/report-archive") ||
      routeKey.startsWith("/api/v2/reports")
    ) {
      this.reportBytes += wire;
    }

    let ep = this.endpoints.get(routeKey);
    if (!ep) {
      if (this.endpoints.size >= this.maxEndpoints) {
        const oldestKey = this.endpoints.keys().next().value;
        if (oldestKey) this.endpoints.delete(oldestKey);
      }
      ep = {
        routeKey,
        module,
        requests: 0,
        rawBytes: 0,
        wireBytes: 0,
        maxResponseBytes: 0,
        cacheHits: 0,
        dbMisses: 0,
        errors: 0,
        lastSeenAtMs: nowMs,
      };
      this.endpoints.set(routeKey, ep);
    }

    ep.requests += 1;
    ep.rawBytes += raw;
    ep.wireBytes += wire;
    if (raw > ep.maxResponseBytes) ep.maxResponseBytes = raw;
    if (params.cacheHit) ep.cacheHits += 1;
    else ep.dbMisses += 1;
    if (params.statusCode >= 400) ep.errors += 1;
    ep.lastSeenAtMs = nowMs;

    const { dayKey, monthKey } = getDateKeys(nowMs);
    this.bumpPeriod(this.byDay, dayKey, this.maxDays, raw, wire, 0);
    this.bumpPeriod(this.byMonth, monthKey, this.maxMonths, raw, wire, 0);
  }

  public recordDbRead(params: {
    operation: string;
    cacheHit: boolean;
    estimatedBytes?: number;
    rowsReturned?: number;
  }): void {
    const est = Math.max(0, Math.round(params.estimatedBytes || 0));
    const rows = Math.max(0, Math.round(params.rowsReturned || 0));
    const nowMs = Date.now();

    let op = this.dbOps.get(params.operation);
    if (!op) {
      op = {
        operation: params.operation,
        queries: 0,
        cacheHits: 0,
        estimatedBytesRead: 0,
        rowsReturned: 0,
      };
      this.dbOps.set(params.operation, op);
    }

    if (params.cacheHit) {
      op.cacheHits += 1;
      this.dbCacheHits += 1;
      this.dbEstimatedSavedBytes += est;
    } else {
      op.queries += 1;
      op.estimatedBytesRead += est;
      op.rowsReturned += rows;
      this.dbQueriesExecuted += 1;
      this.dbEstimatedReadBytes += est;
      const { dayKey, monthKey } = getDateKeys(nowMs);
      this.bumpPeriod(this.byDay, dayKey, this.maxDays, 0, 0, est, true);
      this.bumpPeriod(this.byMonth, monthKey, this.maxMonths, 0, 0, est, true);
    }
  }

  private bumpPeriod(
    map: Map<string, PeriodTransferBucket>,
    key: string,
    maxEntries: number,
    rawBytes: number,
    wireBytes: number,
    dbEstimatedReadBytes: number,
    isDbOnly = false
  ): void {
    let bucket = map.get(key);
    if (!bucket) {
      if (map.size >= maxEntries) {
        const oldestKey = Array.from(map.keys()).sort()[0];
        if (oldestKey) map.delete(oldestKey);
      }
      bucket = { key, requests: 0, rawBytes: 0, wireBytes: 0, dbEstimatedReadBytes: 0 };
      map.set(key, bucket);
    }
    if (!isDbOnly) bucket.requests += 1;
    bucket.rawBytes += rawBytes;
    bucket.wireBytes += wireBytes;
    bucket.dbEstimatedReadBytes += dbEstimatedReadBytes;
  }

  public getSnapshot(): DataTransferStatsSnapshot {
    const nowMs = Date.now();
    const savedByGzipBytes = Math.max(0, this.rawResponseBytes - this.wireResponseBytes);
    const gzipSavingsPercent =
      this.rawResponseBytes > 0
        ? Math.round((savedByGzipBytes / this.rawResponseBytes) * 1000) / 10
        : 0;
    const totalDbAccess = this.dbQueriesExecuted + this.dbCacheHits;
    const dbCacheHitRatePercent =
      totalDbAccess > 0 ? Math.round((this.dbCacheHits / totalDbAccess) * 1000) / 10 : 0;

    const allEndpoints = Array.from(this.endpoints.values());
    const topEndpointsByBytes = [...allEndpoints]
      .sort((a, b) => b.wireBytes - a.wireBytes)
      .slice(0, 15);
    const topEndpointsByCount = [...allEndpoints]
      .sort((a, b) => b.requests - a.requests)
      .slice(0, 15);

    const moduleMap = new Map<
      string,
      { module: string; requests: number; rawBytes: number; wireBytes: number; cacheHits: number }
    >();
    for (const ep of allEndpoints) {
      const existing = moduleMap.get(ep.module) || {
        module: ep.module,
        requests: 0,
        rawBytes: 0,
        wireBytes: 0,
        cacheHits: 0,
      };
      existing.requests += ep.requests;
      existing.rawBytes += ep.rawBytes;
      existing.wireBytes += ep.wireBytes;
      existing.cacheHits += ep.cacheHits;
      moduleMap.set(ep.module, existing);
    }

    return {
      startedAtMs: this.startedAtMs,
      capturedAtMs: nowMs,
      uptimeSeconds: Math.max(0, Math.floor((nowMs - this.startedAtMs) / 1000)),
      disclaimer:
        "Số liệu được đo nhẹ trong bộ nhớ tại tầng ứng dụng (ước lượng), KHÔNG phải hóa đơn Data Transfer/Egress chính thức của Neon. Hãy đối chiếu thêm trên Neon Console → Usage.",
      totals: {
        httpRequests: this.httpRequests,
        rawResponseBytes: this.rawResponseBytes,
        wireResponseBytes: this.wireResponseBytes,
        savedByGzipBytes,
        gzipSavingsPercent,
        pollingRequests: this.pollingRequests,
        pollingZeroDbHits: this.pollingZeroDbHits,
        stateFullLoads: this.stateFullLoads,
        state304Hits: this.state304Hits,
        fileDownloadBytes: this.fileDownloadBytes,
        reportBytes: this.reportBytes,
        syncDeltaBytes: this.syncDeltaBytes,
        dbQueriesExecuted: this.dbQueriesExecuted,
        dbCacheHits: this.dbCacheHits,
        dbCacheHitRatePercent,
        dbEstimatedReadBytes: this.dbEstimatedReadBytes,
        dbEstimatedSavedBytes: this.dbEstimatedSavedBytes,
      },
      topEndpointsByBytes,
      topEndpointsByCount,
      byModule: Array.from(moduleMap.values()).sort((a, b) => b.wireBytes - a.wireBytes),
      byDbOperation: Array.from(this.dbOps.values()).sort(
        (a, b) => b.estimatedBytesRead - a.estimatedBytesRead
      ),
      byDay: Array.from(this.byDay.values()).sort((a, b) => b.key.localeCompare(a.key)),
      byMonth: Array.from(this.byMonth.values()).sort((a, b) => b.key.localeCompare(a.key)),
    };
  }

  public reset(): void {
    this.startedAtMs = Date.now();
    this.endpoints.clear();
    this.dbOps.clear();
    this.byDay.clear();
    this.byMonth.clear();
    this.httpRequests = 0;
    this.rawResponseBytes = 0;
    this.wireResponseBytes = 0;
    this.pollingRequests = 0;
    this.pollingZeroDbHits = 0;
    this.stateFullLoads = 0;
    this.state304Hits = 0;
    this.fileDownloadBytes = 0;
    this.reportBytes = 0;
    this.syncDeltaBytes = 0;
    this.dbQueriesExecuted = 0;
    this.dbCacheHits = 0;
    this.dbEstimatedReadBytes = 0;
    this.dbEstimatedSavedBytes = 0;
  }
}

export const dataTransferMonitor = new DataTransferMonitor();

/**
 * Zero-dependency gzip compression + transfer telemetry middleware for JSON /api/* responses.
 * Explicitly skips SSE streams (/api/db/stream) and binary downloads (/api/files/*).
 */
export function createJsonCompressionAndTelemetryMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.path.startsWith("/api/") || req.path === "/api/db/stream") {
      next();
      return;
    }

    const originalJson = res.json.bind(res);
    const originalEnd = res.end.bind(res);
    let telemetryRecorded = false;

    const recordOnce = (rawBytes: number, wireBytes: number) => {
      if (telemetryRecorded) return;
      telemetryRecorded = true;
      const cacheHit = res.getHeader("X-CLS-Cache") === "HIT";
      const zeroDb = res.getHeader("X-CLS-Zero-DB") === "1";
      dataTransferMonitor.recordHttpRequest({
        path: req.path,
        statusCode: res.statusCode,
        rawBytes,
        wireBytes,
        cacheHit,
        zeroDb,
      });
    };

    res.json = (body: unknown) => {
      if (res.headersSent) return originalJson(body);
      const jsonStr = JSON.stringify(body);
      const rawBuf = Buffer.from(jsonStr, "utf8");
      const acceptEncoding = String(req.headers["accept-encoding"] || "");
      const shouldGzip = rawBuf.length >= 1024 && /\bgzip\b/i.test(acceptEncoding);

      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Vary", "Accept-Encoding");

      if (shouldGzip) {
        try {
          const gzBuf = zlib.gzipSync(rawBuf, { level: zlib.constants.Z_BEST_SPEED });
          if (gzBuf.length < rawBuf.length) {
            res.setHeader("Content-Encoding", "gzip");
            res.setHeader("Content-Length", String(gzBuf.length));
            recordOnce(rawBuf.length, gzBuf.length);
            return originalEnd(gzBuf);
          }
        } catch {
          // Fall back cleanly to uncompressed JSON
        }
      }

      res.setHeader("Content-Length", String(rawBuf.length));
      recordOnce(rawBuf.length, rawBuf.length);
      return originalEnd(rawBuf);
    };

    res.end = ((chunk?: unknown, encodingOrCb?: unknown, cb?: unknown) => {
      if (!telemetryRecorded) {
        let len = 0;
        if (typeof chunk === "string") len = Buffer.byteLength(chunk, (typeof encodingOrCb === "string" ? encodingOrCb : "utf8") as BufferEncoding);
        else if (Buffer.isBuffer(chunk)) len = chunk.length;
        else {
          const cl = Number(res.getHeader("Content-Length") || 0);
          if (Number.isFinite(cl) && cl > 0) len = cl;
        }
        recordOnce(len, len);
      }
      return originalEnd(chunk as any, encodingOrCb as any, cb as any);
    }) as Response["end"];

    next();
  };
}

export function estimateJsonBytes(val: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(val ?? null), "utf8");
  } catch {
    return 0;
  }
}
