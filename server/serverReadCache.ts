import { estimateJsonBytes } from "./dataTransferMonitor";

export interface CachedBucketEntry {
  bucketKey: string;
  items: Record<string, unknown>[];
  updatedAtMs: number;
  updatedByName?: string | null;
  fetchedAtMs: number;
  estimatedBytes: number;
}

export interface CachedArchiveEntry {
  archiveKey: string;
  year: number;
  monthKey: string;
  items: unknown[];
  updatedAtMs: number;
  fetchedAtMs: number;
  estimatedBytes: number;
}

export type EntityVersionMap = Record<
  string,
  Record<string, { version: number; updatedAtMs: number; deletedAtMs: number | null }>
>;

export interface CachedReminderRow {
  scope: string;
  target_id: string;
  last_reminded_at: string;
  count: number;
  channel: string | null;
  updated_at_ms: string;
}

/**
 * Coherent in-memory read cache for Neon PostgreSQL data inside the Node server.
 * - Eliminates repetitive full-table reads (app_buckets, app_report_archives, settings, versions).
 * - Uses strict invalidation on every local write AND cross-instance pg_notify events.
 * - Never shares user-specific preferences across different userIds.
 * - Stores raw bucket data once; callers MUST apply per-request RBAC scrubbing before responding.
 */
class ServerReadCache {
  private buckets = new Map<string, CachedBucketEntry>();
  private allBucketsHydratedAtMs = 0;

  private archives = new Map<string, CachedArchiveEntry>();
  private allArchivesHydratedAtMs = 0;

  private versions: { data: EntityVersionMap; fetchedAtMs: number; estimatedBytes: number } | null = null;
  private reminders: { data: CachedReminderRow[]; fetchedAtMs: number; estimatedBytes: number } | null = null;
  private successfulAlertExecKeys = new Set<string>();
  private successfulAlertExecKeysDay = "";

  // Monotonic server-side change watermark to short-circuit /api/v2/changes when idle
  private changeWatermarkMs = 0;
  private watermarkVerifiedAtMs = 0;
  private stateRevisionCounter = 1;

  // Conservative safety TTLs (invalidated immediately on writes and pg_notify!)
  public readonly bucketTtlMs = 10 * 60 * 1000; // 10 min
  public readonly archiveTtlMs = 15 * 60 * 1000; // 15 min
  public readonly versionsTtlMs = 10 * 60 * 1000; // 10 min
  public readonly remindersTtlMs = 10 * 60 * 1000; // 10 min

  // =========================================================================
  // Revision & Watermark
  // =========================================================================
  public getRevision(): number {
    return this.stateRevisionCounter;
  }

  public bumpRevision(changeTimeMs?: number): void {
    this.stateRevisionCounter += 1;
    const ts = Math.max(Date.now(), Number(changeTimeMs || 0));
    if (ts > this.changeWatermarkMs) {
      this.changeWatermarkMs = ts;
    }
    this.watermarkVerifiedAtMs = Date.now();
  }

  public setWatermark(watermarkMs: number): void {
    if (Number.isFinite(watermarkMs) && watermarkMs > this.changeWatermarkMs) {
      this.changeWatermarkMs = watermarkMs;
    }
    this.watermarkVerifiedAtMs = Date.now();
  }

  public getWatermark(): { watermarkMs: number; verifiedAtMs: number } {
    return {
      watermarkMs: this.changeWatermarkMs,
      verifiedAtMs: this.watermarkVerifiedAtMs,
    };
  }

  public canShortCircuitChangesPoll(sinceMs: number, maxVerifyAgeMs: number): boolean {
    if (sinceMs <= 0) return false;
    if (this.watermarkVerifiedAtMs === 0) return false;
    if (Date.now() - this.watermarkVerifiedAtMs > maxVerifyAgeMs) return false;
    return sinceMs >= this.changeWatermarkMs;
  }

  // =========================================================================
  // Buckets
  // =========================================================================
  public getBucket(bucketKey: string, ttlMs = this.bucketTtlMs): CachedBucketEntry | null {
    const entry = this.buckets.get(bucketKey);
    if (!entry) return null;
    if (Date.now() - entry.fetchedAtMs > ttlMs) {
      this.buckets.delete(bucketKey);
      return null;
    }
    return entry;
  }

  public setBucket(entry: Omit<CachedBucketEntry, "fetchedAtMs" | "estimatedBytes">): CachedBucketEntry {
    const full: CachedBucketEntry = {
      ...entry,
      fetchedAtMs: Date.now(),
      estimatedBytes: estimateJsonBytes(entry.items),
    };
    this.buckets.set(entry.bucketKey, full);
    if (entry.updatedAtMs > this.changeWatermarkMs) {
      this.changeWatermarkMs = entry.updatedAtMs;
    }
    return full;
  }

  public getAllBucketsIfFresh(ttlMs = this.bucketTtlMs): CachedBucketEntry[] | null {
    if (this.allBucketsHydratedAtMs === 0) return null;
    if (Date.now() - this.allBucketsHydratedAtMs > ttlMs) return null;
    return Array.from(this.buckets.values());
  }

  public setAllBuckets(entries: Array<Omit<CachedBucketEntry, "fetchedAtMs" | "estimatedBytes">>): void {
    const now = Date.now();
    this.buckets.clear();
    for (const e of entries) {
      this.buckets.set(e.bucketKey, {
        ...e,
        fetchedAtMs: now,
        estimatedBytes: estimateJsonBytes(e.items),
      });
      if (e.updatedAtMs > this.changeWatermarkMs) {
        this.changeWatermarkMs = e.updatedAtMs;
      }
    }
    this.allBucketsHydratedAtMs = now;
    this.watermarkVerifiedAtMs = now;
  }

  public invalidateBucket(bucketKey: string, changeTimeMs?: number): void {
    this.buckets.delete(bucketKey);
    this.allBucketsHydratedAtMs = 0;
    this.versions = null;
    this.bumpRevision(changeTimeMs);
  }

  public invalidateAllBuckets(changeTimeMs?: number): void {
    this.buckets.clear();
    this.allBucketsHydratedAtMs = 0;
    this.versions = null;
    this.bumpRevision(changeTimeMs);
  }

  // =========================================================================
  // Report Archives
  // =========================================================================
  public getArchive(archiveKey: string, ttlMs = this.archiveTtlMs): CachedArchiveEntry | null {
    const entry = this.archives.get(archiveKey);
    if (!entry) return null;
    if (Date.now() - entry.fetchedAtMs > ttlMs) {
      this.archives.delete(archiveKey);
      return null;
    }
    return entry;
  }

  public setArchive(entry: Omit<CachedArchiveEntry, "fetchedAtMs" | "estimatedBytes">): CachedArchiveEntry {
    const full: CachedArchiveEntry = {
      ...entry,
      fetchedAtMs: Date.now(),
      estimatedBytes: estimateJsonBytes(entry.items),
    };
    this.archives.set(entry.archiveKey, full);
    if (entry.updatedAtMs > this.changeWatermarkMs) {
      this.changeWatermarkMs = entry.updatedAtMs;
    }
    return full;
  }

  public getAllArchivesIfFresh(ttlMs = this.archiveTtlMs): CachedArchiveEntry[] | null {
    if (this.allArchivesHydratedAtMs === 0) return null;
    if (Date.now() - this.allArchivesHydratedAtMs > ttlMs) return null;
    return Array.from(this.archives.values());
  }

  public setAllArchives(entries: Array<Omit<CachedArchiveEntry, "fetchedAtMs" | "estimatedBytes">>): void {
    const now = Date.now();
    this.archives.clear();
    for (const e of entries) {
      this.archives.set(e.archiveKey, {
        ...e,
        fetchedAtMs: now,
        estimatedBytes: estimateJsonBytes(e.items),
      });
      if (e.updatedAtMs > this.changeWatermarkMs) {
        this.changeWatermarkMs = e.updatedAtMs;
      }
    }
    this.allArchivesHydratedAtMs = now;
    this.watermarkVerifiedAtMs = now;
  }

  public invalidateArchive(archiveKey: string, changeTimeMs?: number): void {
    this.archives.delete(archiveKey);
    this.allArchivesHydratedAtMs = 0;
    this.bumpRevision(changeTimeMs);
  }

  public invalidateAllArchives(changeTimeMs?: number): void {
    this.archives.clear();
    this.allArchivesHydratedAtMs = 0;
    this.bumpRevision(changeTimeMs);
  }

  // =========================================================================
  // Entity Version Map & Reminder Logs
  // =========================================================================
  public getVersions(ttlMs = this.versionsTtlMs): { data: EntityVersionMap; estimatedBytes: number } | null {
    if (!this.versions) return null;
    if (Date.now() - this.versions.fetchedAtMs > ttlMs) {
      this.versions = null;
      return null;
    }
    return { data: this.versions.data, estimatedBytes: this.versions.estimatedBytes };
  }

  public setVersions(data: EntityVersionMap): void {
    this.versions = {
      data,
      fetchedAtMs: Date.now(),
      estimatedBytes: estimateJsonBytes(data),
    };
  }

  public invalidateVersions(): void {
    this.versions = null;
    this.bumpRevision();
  }

  public getReminders(ttlMs = this.remindersTtlMs): { data: CachedReminderRow[]; estimatedBytes: number } | null {
    if (!this.reminders) return null;
    if (Date.now() - this.reminders.fetchedAtMs > ttlMs) {
      this.reminders = null;
      return null;
    }
    return { data: this.reminders.data, estimatedBytes: this.reminders.estimatedBytes };
  }

  public setReminders(data: CachedReminderRow[]): void {
    this.reminders = {
      data,
      fetchedAtMs: Date.now(),
      estimatedBytes: estimateJsonBytes(data),
    };
  }

  public invalidateReminders(changeTimeMs?: number): void {
    this.reminders = null;
    this.bumpRevision(changeTimeMs);
  }

  // =========================================================================
  // Scheduled Alert Execution Success Cache (avoids repeated DB checks every tick)
  // =========================================================================
  public markAlertExecutedSuccess(executionKey: string): void {
    const today = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
    if (this.successfulAlertExecKeysDay !== today) {
      this.successfulAlertExecKeys.clear();
      this.successfulAlertExecKeysDay = today;
    }
    this.successfulAlertExecKeys.add(executionKey);
  }

  public hasAlertExecutedSuccess(executionKey: string): boolean {
    const today = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
    if (this.successfulAlertExecKeysDay !== today) {
      this.successfulAlertExecKeys.clear();
      this.successfulAlertExecKeysDay = today;
      return false;
    }
    return this.successfulAlertExecKeys.has(executionKey);
  }

  public invalidateAll(changeTimeMs?: number): void {
    this.buckets.clear();
    this.allBucketsHydratedAtMs = 0;
    this.archives.clear();
    this.allArchivesHydratedAtMs = 0;
    this.versions = null;
    this.reminders = null;
    this.bumpRevision(changeTimeMs);
  }
}

export const serverReadCache = new ServerReadCache();
