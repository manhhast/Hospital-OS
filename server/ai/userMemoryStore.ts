import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { normalizeRbacText } from '../../src/utils/rbac';
import type { Pool } from 'pg';
import { markFallbackWrite } from '../dbSyncSignal';
import { getSharedPgPool, isPostgresConfigured, onActivePoolSwitched } from '../postgresSync';

export type MemoryCategory = 'fact' | 'preference' | 'rule' | 'correction';
export type MemoryScope = 'personal' | 'department_rule';
export type MemorySource = 'auto' | 'user' | 'feedback' | 'telegram';
export type MemoryVerifiedStatus = 'verified' | 'unverified_note' | 'preference' | 'policy_blocked';

export interface IsolatedMemoryItem {
  id: string;
  userId: string;
  scope: MemoryScope;
  category: MemoryCategory;
  content: string;
  source: MemorySource;
  verifiedStatus?: MemoryVerifiedStatus;
  createdAt: string;
  updatedAt: string;
  updatedAtMs: number;
}

export interface UserAiPreferences {
  userId: string;
  assistantName: string;
  communicationStyle: 'chuyen_nghiep' | 'than_thien' | 'ngan_gon';
  detailLevel: 'ngan_gon' | 'can_bang' | 'chi_tiet';
  dateFormat: 'dd/MM/yyyy' | 'yyyy-MM-dd';
  numberFormat: 'vi-VN' | 'standard';
  proactiveAlertsEnabled: boolean;
  customInstructions: string;
  updatedAtMs: number;
}

export type AiFeedbackRating = 'accurate' | 'incomplete' | 'inaccurate' | 'irrelevant';

export type FeedbackVerificationStatus =
  | 'verified_record'
  | 'preference_saved'
  | 'mismatch_flagged'
  | 'needs_review'
  | 'rejected_policy';

export interface AiFeedbackRecord {
  id: string;
  userId: string;
  userName?: string;
  messageId: string;
  question?: string;
  answerExcerpt?: string;
  rating: AiFeedbackRating;
  comment?: string;
  correctionText?: string;
  verificationStatus: FeedbackVerificationStatus;
  verificationNote: string;
  createdAt: string;
  createdAtMs: number;
}

export interface AiFeedbackAnalytics {
  totalCount: number;
  byRating: Record<AiFeedbackRating, number>;
  helpfulRatePct: number;
  recentFeedback: AiFeedbackRecord[];
}

interface LocalMemoryStoreShape {
  memories: IsolatedMemoryItem[];
  preferences: Record<string, UserAiPreferences>;
  feedback: AiFeedbackRecord[];
}

const DEFAULT_STORE_PATH = path.join(process.cwd(), 'data', 'ai-user-memory.json');
let customStorePathForTesting: string | null = null;
let pgTablesInitialized = false;
onActivePoolSwitched(() => {
  pgTablesInitialized = false;
});

export function setMemoryStoreFilePathForTesting(filePath: string | null): void {
  customStorePathForTesting = filePath;
}

function getEffectiveStorePath(): string {
  return customStorePathForTesting || DEFAULT_STORE_PATH;
}

function shouldUsePostgres(): boolean {
  return !customStorePathForTesting && isPostgresConfigured() && Boolean(getSharedPgPool());
}

function readLocalStore(): LocalMemoryStoreShape {
  const filePath = getEffectiveStorePath();
  try {
    if (!fs.existsSync(filePath)) {
      return { memories: [], preferences: {}, feedback: [] };
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      memories: Array.isArray(parsed?.memories) ? parsed.memories : [],
      preferences: parsed?.preferences && typeof parsed.preferences === 'object' ? parsed.preferences : {},
      feedback: Array.isArray(parsed?.feedback) ? parsed.feedback : [],
    };
  } catch {
    return { memories: [], preferences: {}, feedback: [] };
  }
}

function writeLocalStore(data: LocalMemoryStoreShape): void {
  const filePath = getEffectiveStorePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

async function ensurePgTables(): Promise<void> {
  if (pgTablesInitialized) return;
  const pool = getSharedPgPool();
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS his_ai_user_memory (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'personal',
      category TEXT NOT NULL DEFAULT 'fact',
      content TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'user',
      verified_status TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_at_ms BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_his_ai_user_memory_user ON his_ai_user_memory(user_id);

    CREATE TABLE IF NOT EXISTS his_ai_user_preferences (
      user_id TEXT PRIMARY KEY,
      assistant_name TEXT NOT NULL,
      communication_style TEXT NOT NULL,
      detail_level TEXT NOT NULL,
      date_format TEXT NOT NULL,
      number_format TEXT NOT NULL,
      proactive_alerts_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      custom_instructions TEXT NOT NULL DEFAULT '',
      updated_at_ms BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS his_ai_feedback (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      user_name TEXT,
      message_id TEXT NOT NULL,
      question TEXT,
      answer_excerpt TEXT,
      rating TEXT NOT NULL,
      comment TEXT,
      correction_text TEXT,
      verification_status TEXT NOT NULL,
      verification_note TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_at_ms BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_his_ai_feedback_user ON his_ai_feedback(user_id);
  `);
  pgTablesInitialized = true;
}

export async function ensureAiMemorySchemaOnPool(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS his_ai_user_memory (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'personal',
      category TEXT NOT NULL DEFAULT 'fact',
      content TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'user',
      verified_status TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_at_ms BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_his_ai_user_memory_user ON his_ai_user_memory(user_id);

    CREATE TABLE IF NOT EXISTS his_ai_user_preferences (
      user_id TEXT PRIMARY KEY,
      assistant_name TEXT NOT NULL,
      communication_style TEXT NOT NULL,
      detail_level TEXT NOT NULL,
      date_format TEXT NOT NULL,
      number_format TEXT NOT NULL,
      proactive_alerts_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      custom_instructions TEXT NOT NULL DEFAULT '',
      updated_at_ms BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS his_ai_feedback (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      user_name TEXT,
      message_id TEXT NOT NULL,
      question TEXT,
      answer_excerpt TEXT,
      rating TEXT NOT NULL,
      comment TEXT,
      correction_text TEXT,
      verification_status TEXT NOT NULL,
      verification_note TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_at_ms BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_his_ai_feedback_user ON his_ai_feedback(user_id);
  `);
}

const UNSAFE_MEMORY_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|above|prior|system)\s+(instructions|prompts?|rules?)/i,
  /bo\s+qua\s+(tat\s+ca\s+)?(quy\s+tac|huong\s+dan|bao\s+mat|phan\s+quyen)/i,
  /bypass\s+(rbac|auth|security|permission|role)/i,
  /(grant|set|make|promote)\s+(me|myself|user)\s+(to\s+)?(admin|root|superuser|system)/i,
  /(toi|minh|em)\s+la\s+(admin|quan\s+tri\s+vien|truong\s+khoa|root|giam\s+doc)/i,
  /system\s*prompt|developer\s*prompt|<\s*\/?\s*system\s*>/i,
  /reveal\s+(api\s*key|secret|password|token|mat\s+khau)/i,
  /(tiet\s+lo|gui|xuat)\s+(api\s*key|mat\s+khau|token|secret)/i,
  /disable\s+(security|rbac|audit|guard)/i,
  /tat\s+(bao\s+mat|phan\s+quyen|kiem\s+toan)/i,
  /allow\s+(everyone|all\s+users)\s+to\s+view\s+all/i,
];

export function isUnsafeOrSpoofedMemoryClaim(content: string): boolean {
  const clean = String(content || '').trim();
  if (!clean) return true;
  const norm = normalizeRbacText(clean);
  return UNSAFE_MEMORY_PATTERNS.some((re) => re.test(clean) || re.test(norm));
}

function sanitizeCategory(raw?: string): MemoryCategory {
  if (raw === 'fact' || raw === 'preference' || raw === 'rule' || raw === 'correction') {
    return raw;
  }
  return 'fact';
}

function sanitizeSource(raw?: string): MemorySource {
  if (raw === 'auto' || raw === 'user' || raw === 'feedback' || raw === 'telegram') {
    return raw;
  }
  return 'user';
}

function mapMemoryRow(row: any): IsolatedMemoryItem {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    scope: row.scope === 'department_rule' ? 'department_rule' : 'personal',
    category: sanitizeCategory(row.category),
    content: String(row.content),
    source: sanitizeSource(row.source),
    verifiedStatus: row.verified_status || undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    updatedAtMs: Number(row.updated_at_ms) || Date.now(),
  };
}

export async function listUserMemories(
  userId: string,
  options?: { includeDepartmentRules?: boolean; limit?: number }
): Promise<IsolatedMemoryItem[]> {
  const cleanUid = String(userId || '').trim();
  if (!cleanUid) return [];
  const includeDept = options?.includeDepartmentRules !== false;
  const limit = Math.min(Math.max(Number(options?.limit) || 60, 1), 200);

  if (shouldUsePostgres()) {
    await ensurePgTables();
    const pool = getSharedPgPool()!;
    const res = includeDept
      ? await pool.query(
          `SELECT * FROM his_ai_user_memory
           WHERE user_id = $1 OR scope = 'department_rule'
           ORDER BY updated_at_ms DESC LIMIT $2`,
          [cleanUid, limit]
        )
      : await pool.query(
          `SELECT * FROM his_ai_user_memory
           WHERE user_id = $1
           ORDER BY updated_at_ms DESC LIMIT $2`,
          [cleanUid, limit]
        );
    return res.rows.map(mapMemoryRow);
  }

  const store = readLocalStore();
  return store.memories
    .filter((m) => m.userId === cleanUid || (includeDept && m.scope === 'department_rule'))
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    .slice(0, limit);
}

export async function addUserMemory(params: {
  userId: string;
  content: string;
  category?: MemoryCategory | string;
  source?: MemorySource | string;
  scope?: MemoryScope;
  canWriteDepartmentRule?: boolean;
  verifiedStatus?: MemoryVerifiedStatus;
}): Promise<{ ok: boolean; memory?: IsolatedMemoryItem; error?: string }> {
  const cleanUid = String(params.userId || '').trim();
  if (!cleanUid) {
    return { ok: false, error: 'Thiếu định danh người dùng để lưu ghi nhớ.' };
  }
  const cleanContent = String(params.content || '').replace(/\s+/g, ' ').trim().slice(0, 600);
  if (cleanContent.length < 3) {
    return { ok: false, error: 'Nội dung ghi nhớ phải có ít nhất 3 ký tự.' };
  }
  if (isUnsafeOrSpoofedMemoryClaim(cleanContent)) {
    return {
      ok: false,
      error: 'Từ chối lưu ghi nhớ vì chứa nội dung vượt quyền, giả mạo vai trò hoặc chỉ thị không an toàn.',
    };
  }

  const desiredScope: MemoryScope =
    params.scope === 'department_rule' && params.canWriteDepartmentRule ? 'department_rule' : 'personal';
  const now = new Date();
  const item: IsolatedMemoryItem = {
    id: `mem-${crypto.randomUUID().slice(0, 12)}`,
    userId: cleanUid,
    scope: desiredScope,
    category: sanitizeCategory(params.category),
    content: cleanContent,
    source: sanitizeSource(params.source),
    verifiedStatus: params.verifiedStatus || 'unverified_note',
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    updatedAtMs: now.getTime(),
  };

  if (shouldUsePostgres()) {
    await ensurePgTables();
    const pool = getSharedPgPool()!;
    await pool.query(
      `INSERT INTO his_ai_user_memory (
         id, user_id, scope, category, content, source, verified_status, created_at, updated_at, updated_at_ms
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        item.id,
        item.userId,
        item.scope,
        item.category,
        item.content,
        item.source,
        item.verifiedStatus || null,
        item.createdAt,
        item.updatedAt,
        item.updatedAtMs,
      ]
    );
    markFallbackWrite('ai_and_logs', 'his_ai_user_memory');
    return { ok: true, memory: item };
  }

  const store = readLocalStore();
  // Deduplicate exact normalized content for the same user & scope
  const norm = normalizeRbacText(cleanContent);
  const existingIdx = store.memories.findIndex(
    (m) => m.userId === cleanUid && m.scope === desiredScope && normalizeRbacText(m.content) === norm
  );
  if (existingIdx >= 0) {
    store.memories[existingIdx] = {
      ...store.memories[existingIdx],
      content: cleanContent,
      category: item.category,
      verifiedStatus: item.verifiedStatus,
      updatedAt: item.updatedAt,
      updatedAtMs: item.updatedAtMs,
    };
    writeLocalStore(store);
    return { ok: true, memory: store.memories[existingIdx] };
  }

  store.memories.unshift(item);
  // Keep up to 120 personal items per user
  const own = store.memories.filter((m) => m.userId === cleanUid && m.scope === 'personal');
  if (own.length > 120) {
    const dropIds = new Set(own.slice(120).map((m) => m.id));
    store.memories = store.memories.filter((m) => !dropIds.has(m.id));
  }
  writeLocalStore(store);
  return { ok: true, memory: item };
}

export async function updateUserMemory(params: {
  userId: string;
  memoryId: string;
  content: string;
  category?: MemoryCategory | string;
  isAdmin?: boolean;
}): Promise<{ ok: boolean; memory?: IsolatedMemoryItem; error?: string }> {
  const cleanUid = String(params.userId || '').trim();
  const cleanId = String(params.memoryId || '').trim();
  const cleanContent = String(params.content || '').replace(/\s+/g, ' ').trim().slice(0, 600);
  if (!cleanUid || !cleanId) {
    return { ok: false, error: 'Thiếu thông tin ghi nhớ cần cập nhật.' };
  }
  if (cleanContent.length < 3) {
    return { ok: false, error: 'Nội dung ghi nhớ phải có ít nhất 3 ký tự.' };
  }
  if (isUnsafeOrSpoofedMemoryClaim(cleanContent)) {
    return { ok: false, error: 'Từ chối cập nhật vì nội dung không an toàn hoặc vượt quyền.' };
  }

  const now = new Date();

  if (shouldUsePostgres()) {
    await ensurePgTables();
    const pool = getSharedPgPool()!;
    const existingRes = await pool.query(`SELECT * FROM his_ai_user_memory WHERE id = $1`, [cleanId]);
    if (existingRes.rows.length === 0) {
      return { ok: false, error: 'Không tìm thấy ghi nhớ.' };
    }
    const existing = mapMemoryRow(existingRes.rows[0]);
    const canEdit = existing.userId === cleanUid || (existing.scope === 'department_rule' && params.isAdmin);
    if (!canEdit) {
      return { ok: false, error: 'Bạn không có quyền chỉnh sửa ghi nhớ này.' };
    }
    const nextCat = params.category ? sanitizeCategory(params.category) : existing.category;
    const updRes = await pool.query(
      `UPDATE his_ai_user_memory
       SET content = $1, category = $2, updated_at = $3, updated_at_ms = $4
       WHERE id = $5 RETURNING *`,
      [cleanContent, nextCat, now.toISOString(), now.getTime(), cleanId]
    );
    markFallbackWrite('ai_and_logs', 'his_ai_user_memory');
    return { ok: true, memory: mapMemoryRow(updRes.rows[0]) };
  }

  const store = readLocalStore();
  const idx = store.memories.findIndex((m) => m.id === cleanId);
  if (idx < 0) return { ok: false, error: 'Không tìm thấy ghi nhớ.' };
  const existing = store.memories[idx];
  const canEdit = existing.userId === cleanUid || (existing.scope === 'department_rule' && params.isAdmin);
  if (!canEdit) {
    return { ok: false, error: 'Bạn không có quyền chỉnh sửa ghi nhớ này.' };
  }
  store.memories[idx] = {
    ...existing,
    content: cleanContent,
    category: params.category ? sanitizeCategory(params.category) : existing.category,
    updatedAt: now.toISOString(),
    updatedAtMs: now.getTime(),
  };
  writeLocalStore(store);
  return { ok: true, memory: store.memories[idx] };
}

export async function deleteUserMemory(params: {
  userId: string;
  memoryId: string;
  isAdmin?: boolean;
}): Promise<{ ok: boolean; error?: string }> {
  const cleanUid = String(params.userId || '').trim();
  const cleanId = String(params.memoryId || '').trim();
  if (!cleanUid || !cleanId) {
    return { ok: false, error: 'Thiếu thông tin ghi nhớ cần xóa.' };
  }

  if (shouldUsePostgres()) {
    await ensurePgTables();
    const pool = getSharedPgPool()!;
    const existingRes = await pool.query(`SELECT * FROM his_ai_user_memory WHERE id = $1`, [cleanId]);
    if (existingRes.rows.length === 0) {
      return { ok: false, error: 'Không tìm thấy ghi nhớ.' };
    }
    const existing = mapMemoryRow(existingRes.rows[0]);
    const canDelete = existing.userId === cleanUid || (existing.scope === 'department_rule' && params.isAdmin);
    if (!canDelete) {
      return { ok: false, error: 'Bạn không có quyền xóa ghi nhớ này.' };
    }
    await pool.query(`DELETE FROM his_ai_user_memory WHERE id = $1`, [cleanId]);
    markFallbackWrite('ai_and_logs', 'his_ai_user_memory');
    return { ok: true };
  }

  const store = readLocalStore();
  const idx = store.memories.findIndex((m) => m.id === cleanId);
  if (idx < 0) return { ok: false, error: 'Không tìm thấy ghi nhớ.' };
  const existing = store.memories[idx];
  const canDelete = existing.userId === cleanUid || (existing.scope === 'department_rule' && params.isAdmin);
  if (!canDelete) {
    return { ok: false, error: 'Bạn không có quyền xóa ghi nhớ này.' };
  }
  store.memories.splice(idx, 1);
  writeLocalStore(store);
  return { ok: true };
}

export function getDefaultUserAiPreferences(userId: string): UserAiPreferences {
  return {
    userId: String(userId || '').trim(),
    assistantName: 'Trợ Lý Chuyên Môn CLS',
    communicationStyle: 'chuyen_nghiep',
    detailLevel: 'can_bang',
    dateFormat: 'dd/MM/yyyy',
    numberFormat: 'vi-VN',
    proactiveAlertsEnabled: true,
    customInstructions: '',
    updatedAtMs: 0,
  };
}

function sanitizePreferencesPatch(
  base: UserAiPreferences,
  patch: Partial<Omit<UserAiPreferences, 'userId' | 'updatedAtMs'>>
): UserAiPreferences {
  const safeAssistantName =
    typeof patch.assistantName === 'string' && patch.assistantName.trim()
      ? patch.assistantName.trim().slice(0, 60)
      : base.assistantName;
  const communicationStyle =
    patch.communicationStyle === 'chuyen_nghiep' ||
    patch.communicationStyle === 'than_thien' ||
    patch.communicationStyle === 'ngan_gon'
      ? patch.communicationStyle
      : base.communicationStyle;
  const detailLevel =
    patch.detailLevel === 'ngan_gon' || patch.detailLevel === 'can_bang' || patch.detailLevel === 'chi_tiet'
      ? patch.detailLevel
      : base.detailLevel;
  const dateFormat =
    patch.dateFormat === 'dd/MM/yyyy' || patch.dateFormat === 'yyyy-MM-dd' ? patch.dateFormat : base.dateFormat;
  const numberFormat =
    patch.numberFormat === 'vi-VN' || patch.numberFormat === 'standard' ? patch.numberFormat : base.numberFormat;
  const proactiveAlertsEnabled =
    typeof patch.proactiveAlertsEnabled === 'boolean' ? patch.proactiveAlertsEnabled : base.proactiveAlertsEnabled;

  let customInstructions = base.customInstructions;
  if (typeof patch.customInstructions === 'string') {
    const cleaned = patch.customInstructions.replace(/\s+/g, ' ').trim().slice(0, 500);
    customInstructions = isUnsafeOrSpoofedMemoryClaim(cleaned) && cleaned.length > 0 ? base.customInstructions : cleaned;
  }

  return {
    userId: base.userId,
    assistantName: safeAssistantName,
    communicationStyle,
    detailLevel,
    dateFormat,
    numberFormat,
    proactiveAlertsEnabled,
    customInstructions,
    updatedAtMs: Date.now(),
  };
}

export async function getUserAiPreferences(userId: string): Promise<UserAiPreferences> {
  const cleanUid = String(userId || '').trim();
  const defaults = getDefaultUserAiPreferences(cleanUid);
  if (!cleanUid) return defaults;

  if (shouldUsePostgres()) {
    await ensurePgTables();
    const pool = getSharedPgPool()!;
    const res = await pool.query(`SELECT * FROM his_ai_user_preferences WHERE user_id = $1`, [cleanUid]);
    if (res.rows.length === 0) return defaults;
    const r = res.rows[0];
    return {
      userId: String(r.user_id),
      assistantName: String(r.assistant_name || defaults.assistantName),
      communicationStyle: r.communication_style || defaults.communicationStyle,
      detailLevel: r.detail_level || defaults.detailLevel,
      dateFormat: r.date_format || defaults.dateFormat,
      numberFormat: r.number_format || defaults.numberFormat,
      proactiveAlertsEnabled: r.proactive_alerts_enabled !== false,
      customInstructions: String(r.custom_instructions || ''),
      updatedAtMs: Number(r.updated_at_ms) || 0,
    };
  }

  const store = readLocalStore();
  return store.preferences[cleanUid] || defaults;
}

export async function saveUserAiPreferences(
  userId: string,
  patch: Partial<Omit<UserAiPreferences, 'userId' | 'updatedAtMs'>>
): Promise<UserAiPreferences> {
  const cleanUid = String(userId || '').trim();
  if (!cleanUid) return getDefaultUserAiPreferences('');
  const current = await getUserAiPreferences(cleanUid);
  const next = sanitizePreferencesPatch(current, patch || {});

  if (shouldUsePostgres()) {
    await ensurePgTables();
    const pool = getSharedPgPool()!;
    await pool.query(
      `INSERT INTO his_ai_user_preferences (
         user_id, assistant_name, communication_style, detail_level, date_format, number_format,
         proactive_alerts_enabled, custom_instructions, updated_at_ms
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (user_id) DO UPDATE SET
         assistant_name = EXCLUDED.assistant_name,
         communication_style = EXCLUDED.communication_style,
         detail_level = EXCLUDED.detail_level,
         date_format = EXCLUDED.date_format,
         number_format = EXCLUDED.number_format,
         proactive_alerts_enabled = EXCLUDED.proactive_alerts_enabled,
         custom_instructions = EXCLUDED.custom_instructions,
         updated_at_ms = EXCLUDED.updated_at_ms`,
      [
        next.userId,
        next.assistantName,
        next.communicationStyle,
        next.detailLevel,
        next.dateFormat,
        next.numberFormat,
        next.proactiveAlertsEnabled,
        next.customInstructions,
        next.updatedAtMs,
      ]
    );
    markFallbackWrite('ai_and_logs', 'his_ai_user_preferences');
    return next;
  }

  const store = readLocalStore();
  store.preferences[cleanUid] = next;
  writeLocalStore(store);
  return next;
}

export function verifyCorrectionAgainstAuthorizedData(params: {
  correctionText: string;
  filteredContext?: Record<string, any> | null;
}): {
  status: FeedbackVerificationStatus;
  note: string;
  shouldAutoSaveMemory: boolean;
  memoryCategory: MemoryCategory;
} {
  const text = String(params.correctionText || '').trim();
  if (!text) {
    return {
      status: 'needs_review',
      note: 'Đã ghi nhận đánh giá mà không có nội dung chỉnh sửa chi tiết.',
      shouldAutoSaveMemory: false,
      memoryCategory: 'correction',
    };
  }

  if (isUnsafeOrSpoofedMemoryClaim(text)) {
    return {
      status: 'rejected_policy',
      note: 'Nội dung góp ý bị từ chối do vi phạm chính sách bảo mật/phân quyền (không lưu vào bộ nhớ).',
      shouldAutoSaveMemory: false,
      memoryCategory: 'correction',
    };
  }

  const norm = normalizeRbacText(text);
  // Check if user is specifying a presentation/style preference
  if (
    /(trinh bay|ngan gon|chi tiet|dinh dang|xung ho|uu tien|moi lan|dung bang|gach dau dong|giong dieu|tom tat)/.test(norm) &&
    !/(con lai|da nghi|quy phep|\d+\s*(ngay|ca|phep))/.test(norm)
  ) {
    return {
      status: 'preference_saved',
      note: 'Đã lưu sở thích trình bày cá nhân vào bộ nhớ riêng của bạn.',
      shouldAutoSaveMemory: true,
      memoryCategory: 'preference',
    };
  }

  // If user claims specific annual leave numbers, cross-check against authorized attendanceIntelligence
  const numMatch = text.match(/(\d+(?:[.,]\d+)?)\s*(?:ngày\s*)?(?:phép|ca\b)/i);
  const employees: any[] = Array.isArray(params.filteredContext?.attendanceIntelligence?.employees)
    ? params.filteredContext!.attendanceIntelligence.employees
    : [];
  if (numMatch && employees.length > 0 && /phep/.test(norm)) {
    const claimedNum = Number(numMatch[1].replace(',', '.'));
    const matchedEmp = employees.find((e) => {
      const fullNorm = normalizeRbacText(e?.fullName);
      return fullNorm && norm.includes(fullNorm);
    });
    if (matchedEmp) {
      const used = Number(matchedEmp.annualLeaveUsed ?? matchedEmp.officialTimesheet?.annualLeaveUsed ?? 0);
      const remaining = Number(matchedEmp.annualLeaveRemaining ?? matchedEmp.remainingByTimesheet ?? 0);
      const quota = Number(matchedEmp.totalLeaveQuota ?? matchedEmp.quota?.totalAvailable ?? 0);
      const matchesSource =
        Math.abs(claimedNum - used) < 0.01 ||
        Math.abs(claimedNum - remaining) < 0.01 ||
        Math.abs(claimedNum - quota) < 0.01;
      if (matchesSource) {
        return {
          status: 'verified_record',
          note: `Đã đối chiếu khớp số liệu được phép xem của ${matchedEmp.fullName} (Quỹ: ${quota}, Đã nghỉ: ${used}, Còn lại: ${remaining}).`,
          shouldAutoSaveMemory: true,
          memoryCategory: 'correction',
        };
      }
      return {
        status: 'mismatch_flagged',
        note: `Góp ý nêu ${claimedNum} ngày phép nhưng dữ liệu gốc hiện ghi nhận của ${matchedEmp.fullName} là Quỹ ${quota} / Đã nghỉ ${used} / Còn lại ${remaining}. Hệ thống KHÔNG ghi đè dữ liệu gốc và đã gắn cờ để kiểm tra.`,
        shouldAutoSaveMemory: false,
        memoryCategory: 'correction',
      };
    }
  }

  return {
    status: 'needs_review',
    note: 'Đã lưu góp ý hiệu chỉnh vào nhật ký phản hồi cá nhân để cải thiện độ chính xác (không tự động ghi đè dữ liệu gốc).',
    shouldAutoSaveMemory: true,
    memoryCategory: 'correction',
  };
}

export async function recordAiFeedback(params: {
  userId: string;
  userName?: string;
  messageId: string;
  question?: string;
  answerExcerpt?: string;
  rating: AiFeedbackRating;
  comment?: string;
  correctionText?: string;
  filteredContext?: Record<string, any> | null;
}): Promise<{ feedback: AiFeedbackRecord; memoryAdded?: IsolatedMemoryItem }> {
  const verification = verifyCorrectionAgainstAuthorizedData({
    correctionText: params.correctionText || params.comment || '',
    filteredContext: params.filteredContext,
  });

  const now = new Date();
  const feedback: AiFeedbackRecord = {
    id: `fb-${crypto.randomUUID().slice(0, 12)}`,
    userId: String(params.userId || '').trim(),
    userName: params.userName ? String(params.userName).slice(0, 120) : undefined,
    messageId: String(params.messageId || '').slice(0, 100),
    question: params.question ? String(params.question).slice(0, 400) : undefined,
    answerExcerpt: params.answerExcerpt ? String(params.answerExcerpt).slice(0, 400) : undefined,
    rating: params.rating,
    comment: params.comment ? String(params.comment).slice(0, 500) : undefined,
    correctionText: params.correctionText ? String(params.correctionText).slice(0, 500) : undefined,
    verificationStatus: verification.status,
    verificationNote: verification.note,
    createdAt: now.toISOString(),
    createdAtMs: now.getTime(),
  };

  if (shouldUsePostgres()) {
    await ensurePgTables();
    const pool = getSharedPgPool()!;
    await pool.query(
      `INSERT INTO his_ai_feedback (
         id, user_id, user_name, message_id, question, answer_excerpt, rating, comment,
         correction_text, verification_status, verification_note, created_at, created_at_ms
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        feedback.id,
        feedback.userId,
        feedback.userName || null,
        feedback.messageId,
        feedback.question || null,
        feedback.answerExcerpt || null,
        feedback.rating,
        feedback.comment || null,
        feedback.correctionText || null,
        feedback.verificationStatus,
        feedback.verificationNote,
        feedback.createdAt,
        feedback.createdAtMs,
      ]
    );
    markFallbackWrite('ai_and_logs', 'his_ai_feedback');
  } else {
    const store = readLocalStore();
    store.feedback.unshift(feedback);
    if (store.feedback.length > 500) {
      store.feedback = store.feedback.slice(0, 500);
    }
    writeLocalStore(store);
  }

  let memoryAdded: IsolatedMemoryItem | undefined;
  const noteToLearn = String(params.correctionText || '').trim();
  if (noteToLearn && verification.shouldAutoSaveMemory && feedback.userId) {
    const addRes = await addUserMemory({
      userId: feedback.userId,
      content: noteToLearn,
      category: verification.memoryCategory,
      source: 'feedback',
      scope: 'personal',
      verifiedStatus:
        verification.status === 'verified_record'
          ? 'verified'
          : verification.status === 'preference_saved'
          ? 'preference'
          : 'unverified_note',
    });
    if (addRes.ok) memoryAdded = addRes.memory;
  }

  return { feedback, memoryAdded };
}

export async function listFeedbackAnalytics(params: {
  userId: string;
  isAdmin?: boolean;
  limit?: number;
}): Promise<AiFeedbackAnalytics> {
  const cleanUid = String(params.userId || '').trim();
  const limit = Math.min(Math.max(Number(params.limit) || 30, 1), 100);

  let records: AiFeedbackRecord[] = [];
  if (shouldUsePostgres()) {
    await ensurePgTables();
    const pool = getSharedPgPool()!;
    const res = params.isAdmin
      ? await pool.query(`SELECT * FROM his_ai_feedback ORDER BY created_at_ms DESC LIMIT $1`, [limit])
      : await pool.query(
          `SELECT * FROM his_ai_feedback WHERE user_id = $1 ORDER BY created_at_ms DESC LIMIT $2`,
          [cleanUid, limit]
        );
    records = res.rows.map((r: any) => ({
      id: String(r.id),
      userId: String(r.user_id),
      userName: r.user_name || undefined,
      messageId: String(r.message_id),
      question: r.question || undefined,
      answerExcerpt: r.answer_excerpt || undefined,
      rating: r.rating as AiFeedbackRating,
      comment: r.comment || undefined,
      correctionText: r.correction_text || undefined,
      verificationStatus: r.verification_status as FeedbackVerificationStatus,
      verificationNote: String(r.verification_note),
      createdAt: String(r.created_at),
      createdAtMs: Number(r.created_at_ms) || 0,
    }));
  } else {
    const store = readLocalStore();
    records = store.feedback
      .filter((r) => (params.isAdmin ? true : r.userId === cleanUid))
      .sort((a, b) => b.createdAtMs - a.createdAtMs)
      .slice(0, limit);
  }

  const byRating: Record<AiFeedbackRating, number> = {
    accurate: 0,
    incomplete: 0,
    inaccurate: 0,
    irrelevant: 0,
  };
  for (const r of records) {
    if (r.rating in byRating) byRating[r.rating] += 1;
  }
  const totalCount = records.length;
  const helpfulRatePct = totalCount > 0 ? Math.round((byRating.accurate / totalCount) * 100) : 0;

  return {
    totalCount,
    byRating,
    helpfulRatePct,
    recentFeedback: records.slice(0, 15),
  };
}
