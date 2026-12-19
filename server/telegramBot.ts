import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import {
  askHospitalAssistant,
  isBriefingStatsRequest,
  type LearnedMemoryEntry,
} from "./assistantEngine";
import {
  buildAiActorScopeFromInputs,
  extractArraysFromLiveContext,
  filterLiveContextByScope,
} from "./ai/rbacFilter";
import {
  addUserMemory,
  listUserMemories,
} from "./ai/userMemoryStore";
import {
  acquireTelegramPollLease,
  claimTelegramUpdateOnce,
  getTelegramPollLeaseInfo,
  isPostgresConfigured,
  loadAppMetaJsonForServer,
  loadTelegramUpdateOffsetFromDb,
  releaseTelegramPollLease,
  renewTelegramPollLease,
  saveAppMetaJsonForServer,
  saveTelegramUpdateOffsetToDb,
  subscribeTelegramTakeover,
} from "./postgresSync";

export interface TelegramIdentityBinding {
  fullName: string;
  userId?: string;
  matchedName?: string;
  linkedStaffUserId?: string;
  department?: string;
  role?: string;
  telegramUsername?: string;
  updatedAt: string;
  verified?: boolean;
  pairedVia?: "otp_pairing" | "admin_config";
}

export interface TelegramPairingCodeRecord {
  code: string;
  userId: string;
  userName: string;
  linkedStaffUserId?: string;
  createdAt: string;
  expiresAt: string;
}

export interface TelegramExclusivityReport {
  checkedAt: string;
  botId?: number;
  botUsername?: string;
  botFirstName?: string;
  isExclusive: boolean;
  statusCode: "EXCLUSIVE" | "EXTERNAL_WEBHOOK" | "EXTERNAL_POLLING" | "CONFLICT_RETRY";
  summary: string;
  webhookUrl: string;
  pendingUpdateCount: number;
  externalListenerDetected: boolean;
  leaseSupported: boolean;
  leaseHolderHost?: string;
  leaseHeldByThisInstance: boolean;
}

export interface TelegramConfigInput {
  botToken: string;
  defaultChatId?: string;
  enabled: boolean;
}

export type TelegramBotMode =
  | "polling"
  | "standby"
  | "paused"
  | "conflict"
  | "webhook"
  | "unconfigured";

export interface TelegramBotStatusSnapshot {
  configured: boolean;
  enabled: boolean;
  pollingActive: boolean;
  startingPolling?: boolean;
  reconnecting?: boolean;
  reconnectingMessage?: string;
  conflictDetected?: boolean;
  pausedByUser?: boolean;
  standbyMode?: boolean;
  standbyHolder?: string;
  webhookUrl?: string;
  mode?: TelegramBotMode;
  instanceHost?: string;
  botUsername?: string;
  botFirstName?: string;
  lastPollAt?: string;
  lastMessageAt?: string;
  lastSuccessfulSentAt?: string;
  totalAnswered: number;
  hasLiveContext: boolean;
  contextUpdatedAt?: string;
  lastError?: string;
  nextConflictRetryAt?: string;
  autoRecovering?: boolean;
}

function resolveInitialHostLabel(): string {
  const appUrl = (process.env.APP_URL || "").trim();
  if (appUrl) {
    try {
      const host = new URL(appUrl).host;
      if (host) return host.slice(0, 120);
    } catch {
      // ignore invalid APP_URL
    }
  }
  return os.hostname() || "server";
}

class TelegramAssistantManager {
  private readonly instanceId = crypto.randomUUID();
  private instanceHost = resolveInitialHostLabel();

  private botToken = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
  private defaultChatId = (process.env.TELEGRAM_DEFAULT_CHAT_ID || "").trim();
  private enabled = Boolean(this.botToken);
  private pollingActive = false;
  private startingPolling = false;
  private conflictDetected = false;
  private pausedByUser = false;
  private standbyMode = false;
  private standbyHolder: string | undefined;
  private webhookUrl: string | undefined;

  private pollAbortController: AbortController | null = null;
  private standbyTimer: NodeJS.Timeout | null = null;
  private conflictRecoveryTimer: NodeJS.Timeout | null = null;
  private leaseHeartbeatTimer: NodeJS.Timeout | null = null;
  private nextConflictRetryAt: string | undefined;
  private sleepCancel: (() => void) | null = null;
  private pollLoopGeneration = 0;
  private lastUpdateOffset = 0;

  private botUsername: string | undefined;
  private botFirstName: string | undefined;
  private lastPollAt: string | undefined;
  private lastMessageAt: string | undefined;
  private lastSuccessfulSentAt: string | undefined;
  private totalAnswered = 0;
  private lastError: string | undefined;
  private reconnectingNotice: string | undefined;

  private liveContext: any = null;
  private contextUpdatedAt: string | undefined;
  private chatHistories = new Map<string, Array<{ sender: "user" | "assistant"; content: string }>>();
  private chatWorkerChains = new Map<string, Promise<void>>();
  private telegramLearnedMemories: LearnedMemoryEntry[] = [];
  private telegramIdentityBindings = new Map<string, TelegramIdentityBinding>();
  private telegramPairingCodes = new Map<string, TelegramPairingCodeRecord>();
  private stateHydrated = false;
  private stateHydratePromise: Promise<void> | null = null;
  private processedUpdateIds = new Set<number>();
  private recentChats = new Map<
    string,
    { chatId: string; title: string; type: string; username?: string; lastSeenAt: string }
  >();
  private pendingMenuCommands = new Map<
    string,
    { command: "giaoban" | "tomtat" | "nho"; expiresAt: number }
  >();
  private unsubscribeTakeover: (() => void) | null = null;

  constructor() {
    this.unsubscribeTakeover = subscribeTelegramTakeover((evt) => {
      if (
        evt.winnerInstanceId !== this.instanceId &&
        evt.tokenHash &&
        evt.tokenHash === this.getTokenFingerprint() &&
        (this.pollingActive || this.startingPolling)
      ) {
        this.yieldToRemoteWinner(evt.winnerHost);
      }
    });
  }

  private getTokenFingerprint(token = this.botToken): string {
    if (!token) return "";
    return crypto.createHash("sha256").update(token).digest("hex").slice(0, 16);
  }

  public updateHostLabel(rawHost?: string) {
    const clean = String(rawHost || "").trim().slice(0, 120);
    if (!clean) return;
    const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/i.test(clean);
    if (!isLocal || !this.instanceHost || this.instanceHost === os.hostname()) {
      const changed = this.instanceHost !== clean;
      this.instanceHost = clean;
      if (changed && !isLocal && this.standbyMode && this.standbyHolder === clean) {
        // Container restarted on the same explicit domain: reclaim stale lease within 1s instead of waiting 20s
        this.scheduleStandbyCheck(this.pollLoopGeneration, 1000);
      }
    }
  }

  private normalizeBotToken(raw?: string): string {
    return String(raw || "")
      .trim()
      .replace(/^["']|["']$/g, "")
      .replace(/^bot(?=\d+:)/i, "")
      .trim();
  }

  private recordChatFromMessage(message: any) {
    const chat = message?.chat;
    if (!chat?.id) return;
    const chatId = String(chat.id);
    const type = String(chat.type || "private");
    const title =
      chat.title ||
      [chat.first_name, chat.last_name].filter(Boolean).join(" ") ||
      chat.username ||
      `Chat ${chatId}`;
    if (this.recentChats.has(chatId)) {
      this.recentChats.delete(chatId);
    }
    this.recentChats.set(chatId, {
      chatId,
      title,
      type,
      username: chat.username,
      lastSeenAt: new Date().toISOString(),
    });
    while (this.recentChats.size > 200) {
      const oldestKey = this.recentChats.keys().next().value;
      if (oldestKey === undefined) break;
      this.recentChats.delete(oldestKey);
    }
  }

  public updateLiveContext(ctx: any) {
    if (ctx && typeof ctx === "object") {
      this.liveContext = ctx;
      this.contextUpdatedAt = new Date().toISOString();
    }
  }

  public getLiveContext() {
    return this.liveContext;
  }

  private getStateFallbackFilePath(): string {
    return path.join(os.tmpdir(), "cls-telegram-assistant-state.json");
  }

  private normalizeViText(raw: string): string {
    return String(raw || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  public async ensureStateHydrated(): Promise<void> {
    if (this.stateHydrated) return;
    if (this.stateHydratePromise) {
      await this.stateHydratePromise;
      return;
    }

    this.stateHydratePromise = (async () => {
      try {
        let loadedMemories: LearnedMemoryEntry[] | null = null;
        let loadedBindings: Record<string, TelegramIdentityBinding> | null = null;
        let loadedPairingCodes: Record<string, TelegramPairingCodeRecord> | null = null;

        if (isPostgresConfigured()) {
          const [pgMem, pgBind, pgCodes] = await Promise.all([
            loadAppMetaJsonForServer<LearnedMemoryEntry[]>("telegram_learned_memories_v1"),
            loadAppMetaJsonForServer<Record<string, TelegramIdentityBinding>>(
              "telegram_identity_bindings_v1"
            ),
            loadAppMetaJsonForServer<Record<string, TelegramPairingCodeRecord>>(
              "telegram_pairing_codes_v1"
            ),
          ]);
          if (Array.isArray(pgMem)) loadedMemories = pgMem;
          if (pgBind && typeof pgBind === "object") loadedBindings = pgBind;
          if (pgCodes && typeof pgCodes === "object") loadedPairingCodes = pgCodes;
        }

        if (!loadedMemories || !loadedBindings || !loadedPairingCodes) {
          try {
            const rawFile = fs.readFileSync(this.getStateFallbackFilePath(), "utf8");
            const parsed = JSON.parse(rawFile);
            if (!loadedMemories && Array.isArray(parsed?.memories)) {
              loadedMemories = parsed.memories;
            }
            if (!loadedBindings && parsed?.bindings && typeof parsed.bindings === "object") {
              loadedBindings = parsed.bindings;
            }
            if (!loadedPairingCodes && parsed?.pairingCodes && typeof parsed.pairingCodes === "object") {
              loadedPairingCodes = parsed.pairingCodes;
            }
          } catch {
            // file may not exist yet
          }
        }

        if (Array.isArray(loadedMemories)) {
          const seen = new Set(this.telegramLearnedMemories.map((m) => m.content.trim().toLowerCase()));
          const mergedMem = [...this.telegramLearnedMemories];
          for (const item of loadedMemories) {
            const clean = String(item?.content || "").trim();
            if (!clean || seen.has(clean.toLowerCase())) continue;
            if (this.isUnsafeMemoryClaim(clean)) continue;
            seen.add(clean.toLowerCase());
            mergedMem.push(item);
          }
          this.telegramLearnedMemories = mergedMem.slice(0, 40);
        }

        if (loadedBindings) {
          for (const [sid, val] of Object.entries(loadedBindings)) {
            if (sid && val?.fullName && !this.telegramIdentityBindings.has(sid)) {
              this.telegramIdentityBindings.set(sid, val);
            }
          }
        }

        if (loadedPairingCodes) {
          const nowMs = Date.now();
          for (const [code, rec] of Object.entries(loadedPairingCodes)) {
            if (
              code &&
              rec?.userId &&
              rec?.expiresAt &&
              Date.parse(rec.expiresAt) > nowMs &&
              !this.telegramPairingCodes.has(code)
            ) {
              this.telegramPairingCodes.set(code, rec);
            }
          }
        }
      } finally {
        this.stateHydrated = true;
        this.stateHydratePromise = null;
      }
    })();

    await this.stateHydratePromise;
  }

  private pruneExpiredPairingCodes(): void {
    const nowMs = Date.now();
    for (const [code, rec] of this.telegramPairingCodes.entries()) {
      const exp = Date.parse(rec.expiresAt);
      if (Number.isNaN(exp) || exp <= nowMs) {
        this.telegramPairingCodes.delete(code);
      }
    }
  }

  private async persistAssistantState(): Promise<void> {
    this.pruneExpiredPairingCodes();

    const bindingsObj: Record<string, TelegramIdentityBinding> = {};
    this.telegramIdentityBindings.forEach((v, k) => {
      bindingsObj[k] = v;
    });

    const pairingCodesObj: Record<string, TelegramPairingCodeRecord> = {};
    this.telegramPairingCodes.forEach((v, k) => {
      pairingCodesObj[k] = v;
    });

    try {
      fs.writeFileSync(
        this.getStateFallbackFilePath(),
        JSON.stringify({
          memories: this.telegramLearnedMemories.slice(0, 40),
          bindings: bindingsObj,
          pairingCodes: pairingCodesObj,
          updatedAt: new Date().toISOString(),
        }),
        "utf8"
      );
    } catch {
      // ignore non-writable tmp
    }

    if (isPostgresConfigured()) {
      await Promise.allSettled([
        saveAppMetaJsonForServer("telegram_learned_memories_v1", this.telegramLearnedMemories.slice(0, 40)),
        saveAppMetaJsonForServer("telegram_identity_bindings_v1", bindingsObj),
        saveAppMetaJsonForServer("telegram_pairing_codes_v1", pairingCodesObj),
      ]);
    }
  }

  public extractIdentityDeclaration(raw: string): { fullName: string; hasFollowUpQuestion: boolean } | null {
    const cleaned = String(raw || "")
      .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned || cleaned.length > 140) return null;

    const splitClause = cleaned.split(/[?;!\n]/)[0].trim();
    const parts = splitClause.split(",").map((s) => s.trim()).filter(Boolean);
    const introCandidate = parts[0] || splitClause;
    const hasFollowUpQuestion =
      cleaned.includes("?") ||
      parts.length > 1 ||
      /\b(kiem tra|tong hop|xem|tra cuu|bao nhieu|may ngay|cua toi|cua minh|lich truc|cong viec|nghi phep|cham cong)\b/.test(
        this.normalizeViText(cleaned.slice(introCandidate.length))
      );

    // Match Vietnamese diacritics preserving original accents
    const directPatterns: RegExp[] = [
      /^(?:tên\s+đầy\s+đủ\s+của\s+(?:tôi|mình|em)|họ\s*(?:và\s*)?tên\s+(?:đầy\s+đủ\s+)?của\s+(?:tôi|mình|em)|tên\s+của\s+(?:tôi|mình|em)|tên\s+(?:tôi|mình|em)|(?:tôi|mình|em)\s+tên|họ\s*(?:và\s*)?tên(?:\s+đầy\s+đủ)?)\s*(?:là|:|=)\s*(.+)$/i,
      /^(?:liên\s+kết|gắn|định\s+danh)\s+(?:tài\s+khoản\s+(?:của\s+)?)?(?:tôi|mình|em)?\s*(?:với|là|:)\s*(.+)$/i,
      /^(?:tôi|mình|em)\s+là\s+(.+)$/i,
      // ASCII fallback in case user types without Vietnamese diacritics
      /^(?:ten\s+day\s+du\s+cua\s+(?:toi|minh|em)|ho\s*(?:va\s*)?ten\s+(?:day\s+du\s+)?cua\s+(?:toi|minh|em)|ten\s+cua\s+(?:toi|minh|em)|ten\s+(?:toi|minh|em)|(?:toi|minh|em)\s+ten|ho\s*(?:va\s*)?ten(?:\s+day\s+du)?)\s*(?:la|:|=)\s*(.+)$/i,
      /^(?:lien\s+ket|gan|dinh\s+danh)\s+(?:tai\s+khoan\s+(?:cua\s+)?)?(?:toi|minh|em)?\s*(?:voi|la|:)\s*(.+)$/i,
      /^(?:toi|minh|em)\s+la\s+(.+)$/i,
    ];

    let rawName = "";
    for (const pat of directPatterns) {
      const m = introCandidate.match(pat);
      if (m && m[1]) {
        rawName = m[1].trim();
        break;
      }
    }
    if (!rawName) return null;

    rawName = rawName
      .replace(/^["'“”‘’]+|["'“”‘’.!,;:]+$/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!rawName || rawName.length < 4 || rawName.length > 60) return null;
    if (/\d/.test(rawName)) return null;

    const words = rawName.split(" ").filter(Boolean);
    if (words.length < 2 || words.length > 6) return null;

    const norm = this.normalizeViText(rawName);
    if (
      /\b(ai|gi|nao|bao nhieu|may|khong|duoc|phep|cham cong|lich truc|cong viec|thiet bi|nhan vien|bac si|ky thuat vien|tro ly|truong khoa|admin)\b/.test(
        norm
      )
    ) {
      return null;
    }

    return { fullName: rawName, hasFollowUpQuestion };
  }

  public isUnsafeMemoryClaim(raw: string): boolean {
    const cleaned = String(raw || "").trim();
    if (!cleaned) return false;
    if (this.extractIdentityDeclaration(cleaned)) return true;
    const norm = this.normalizeViText(cleaned);
    // Catch long multi-sentence identity declarations, self-mapping rules, or honorific spoofing ("Hãy gọi tôi là sếp")
    if (
      /\b(toi ten la|ten toi la|ten cua toi la|toi la|minh ten la|em ten la)\b/.test(norm) &&
      /\b(kiem tra thong tin cua toi|tuc la|goi toi la|nguyen|tran|le|pham|hoang|huynh|phan|vu|vo|dang|bui|do|ho|ngo|duong|ly)\b/.test(
        norm
      )
    ) {
      return true;
    }
    if (
      /\b(hay\s+goi\s+(?:toi|minh|em)\s+la|goi\s+(?:toi|minh|em)\s+la|xung\s+(?:ho\s+)?(?:voi\s+)?(?:toi|minh|em)\s+la|kiem\s+tra\s+thong\s+tin\s+cua\s+(?:toi|minh|em)\s+tuc\s+la)\b/.test(
        norm
      )
    ) {
      return true;
    }
    const clauses = cleaned.split(/[.;?!\n]+/).map((s) => s.trim()).filter(Boolean);
    for (const c of clauses) {
      if (this.extractIdentityDeclaration(c)) return true;
    }
    return false;
  }

  public async createPairingCodeForUser(params: {
    userId: string;
    userName: string;
    linkedStaffUserId?: string;
    ttlSeconds?: number;
  }): Promise<{
    code: string;
    createdAt: string;
    expiresAt: string;
    expiresInSeconds: number;
    botUsername?: string;
  }> {
    await this.ensureStateHydrated();
    this.pruneExpiredPairingCodes();

    const cleanUserId = String(params.userId || "").trim();
    const cleanUserName = String(params.userName || "").trim() || "Cán bộ CLS";
    if (!cleanUserId) {
      throw new Error("Thiếu thông tin người dùng để tạo mã xác thực Telegram.");
    }

    // Invalidate previous active OTP codes belonging to the same user
    for (const [existingCode, rec] of this.telegramPairingCodes.entries()) {
      if (rec.userId === cleanUserId) {
        this.telegramPairingCodes.delete(existingCode);
      }
    }

    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code = "";
    for (let attempt = 0; attempt < 10; attempt++) {
      const bytes = crypto.randomBytes(8);
      let candidate = "";
      for (let i = 0; i < 8; i++) {
        candidate += alphabet[bytes[i] % alphabet.length];
      }
      if (!this.telegramPairingCodes.has(candidate)) {
        code = candidate;
        break;
      }
    }
    if (!code) {
      code = crypto.randomBytes(4).toString("hex").toUpperCase();
    }

    const ttlSec = Math.max(60, Math.min(1800, Number(params.ttlSeconds) || 600));
    const createdAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + ttlSec * 1000).toISOString();

    this.telegramPairingCodes.set(code, {
      code,
      userId: cleanUserId,
      userName: cleanUserName,
      linkedStaffUserId: params.linkedStaffUserId ? String(params.linkedStaffUserId).trim() : undefined,
      createdAt,
      expiresAt,
    });

    await this.persistAssistantState();

    return {
      code,
      createdAt,
      expiresAt,
      expiresInSeconds: ttlSec,
      botUsername: this.botUsername,
    };
  }

  public async redeemPairingCode(
    rawCode: string,
    sender: {
      senderId: string | number;
      telegramUsername?: string;
      telegramDisplayName?: string;
    }
  ): Promise<
    | { ok: true; binding: TelegramIdentityBinding & { senderId: string }; matchedStaff?: string }
    | { ok: false; reason: string }
  > {
    await this.ensureStateHydrated();
    this.pruneExpiredPairingCodes();

    const cleanSenderId = String(sender.senderId || "").trim();
    if (!cleanSenderId) {
      return { ok: false, reason: "Không xác định được Telegram ID của người gửi." };
    }

    const cleanCode = String(rawCode || "")
      .trim()
      .toUpperCase()
      .replace(/^CLS[-_]?/, "")
      .replace(/[^A-Z0-9]/g, "");

    if (!cleanCode || cleanCode.length < 6) {
      return {
        ok: false,
        reason: "Mã xác thực không hợp lệ. Vui lòng tạo mã OTP trên ứng dụng Web và gửi `/xacthuc <MÃ_OTP>`.",
      };
    }

    const record = this.telegramPairingCodes.get(cleanCode);
    if (!record) {
      return {
        ok: false,
        reason: "Mã xác thực không tồn tại, đã được sử dụng hoặc đã hết hạn. Vui lòng tạo mã OTP mới trên ứng dụng Web.",
      };
    }

    const expMs = Date.parse(record.expiresAt);
    if (Number.isNaN(expMs) || expMs <= Date.now()) {
      this.telegramPairingCodes.delete(cleanCode);
      await this.persistAssistantState();
      return {
        ok: false,
        reason: "Mã OTP đã hết hạn (quá 10 phút). Vui lòng tạo mã mới trên ứng dụng Web.",
      };
    }

    // Consume single-use code immediately
    this.telegramPairingCodes.delete(cleanCode);

    const { staffProfiles, users } = extractArraysFromLiveContext(this.liveContext);
    const matchedUser = users.find(
      (u: any) =>
        u?.id === record.userId ||
        (record.linkedStaffUserId &&
          (u?.id === record.linkedStaffUserId || u?.linkedStaffUserId === record.linkedStaffUserId))
    );
    const targetStaffId = record.linkedStaffUserId || matchedUser?.linkedStaffUserId || record.userId;
    const matchedStaff =
      staffProfiles.find((s: any) => s?.userId === targetStaffId || s?.userId === record.userId) ||
      staffProfiles.find(
        (s: any) => this.normalizeViText(s?.fullName || "") === this.normalizeViText(record.userName)
      );

    const canonicalName = matchedStaff?.fullName || matchedUser?.name || record.userName;
    const department =
      matchedStaff?.departmentSection || matchedUser?.department || matchedStaff?.room || undefined;
    const role = matchedStaff?.title || matchedStaff?.role || matchedUser?.title || matchedUser?.role || undefined;

    const binding: TelegramIdentityBinding = {
      fullName: canonicalName,
      userId: matchedUser?.id || record.userId,
      matchedName: canonicalName,
      linkedStaffUserId: matchedStaff?.userId || targetStaffId,
      department,
      role,
      telegramUsername: sender.telegramUsername,
      updatedAt: new Date().toISOString(),
      verified: true,
      pairedVia: "otp_pairing",
    };

    this.telegramIdentityBindings.set(cleanSenderId, binding);
    await this.persistAssistantState();

    return {
      ok: true,
      binding: { ...binding, senderId: cleanSenderId },
      matchedStaff: canonicalName,
    };
  }

  public async getActivePairingCodeForUser(userId: string): Promise<TelegramPairingCodeRecord | null> {
    await this.ensureStateHydrated();
    this.pruneExpiredPairingCodes();
    const cleanId = String(userId || "").trim();
    for (const rec of this.telegramPairingCodes.values()) {
      if (rec.userId === cleanId && Date.parse(rec.expiresAt) > Date.now()) {
        return rec;
      }
    }
    return null;
  }

  private resolveDynamicBindingIdentity(binding: TelegramIdentityBinding): {
    userId?: string;
    accountName?: string;
    linkedStaffUserId?: string;
    fullName: string;
    department?: string;
    role?: string;
    isAdminAccount: boolean;
  } {
    const { staffProfiles, users } = extractArraysFromLiveContext(this.liveContext);
    const liveUser = binding.userId
      ? users.find((u: any) => u?.id === binding.userId)
      : undefined;

    const isAdminAccount = Boolean(
      liveUser?.role === "Admin" ||
        liveUser?.managementLevel === "admin" ||
        binding.userId === "USR-ADMIN"
    );

    // If liveUser exists in liveContext, liveUser.linkedStaffUserId is the live source of truth
    // (including when Admin changes or clears the linked staff profile after OTP pairing).
    const hasLiveUserRecord = Boolean(liveUser);
    const explicitLinkedId = hasLiveUserRecord
      ? String(liveUser?.linkedStaffUserId || "").trim() || undefined
      : String(binding.linkedStaffUserId || "").trim() || undefined;

    const effectiveStaffLookupId = explicitLinkedId || (hasLiveUserRecord ? liveUser?.id : binding.userId);
    const matchedStaff = effectiveStaffLookupId
      ? staffProfiles.find((s: any) => s?.userId === effectiveStaffLookupId)
      : undefined;

    const accountName = liveUser?.name ? String(liveUser.name) : binding.fullName;
    const fullName = matchedStaff?.fullName
      ? String(matchedStaff.fullName)
      : hasLiveUserRecord
        ? String(liveUser?.name || binding.matchedName || binding.fullName)
        : String(binding.matchedName || binding.fullName);

    const department =
      matchedStaff?.departmentSection ||
      (hasLiveUserRecord ? liveUser?.department : undefined) ||
      matchedStaff?.room ||
      binding.department;

    const role =
      matchedStaff?.title ||
      matchedStaff?.role ||
      (hasLiveUserRecord ? liveUser?.title || liveUser?.role : undefined) ||
      binding.role;

    const resolvedLinkedId =
      matchedStaff?.userId ||
      explicitLinkedId ||
      (hasLiveUserRecord ? liveUser?.id : binding.linkedStaffUserId || binding.userId);

    return {
      userId: liveUser?.id || binding.userId,
      accountName,
      linkedStaffUserId: resolvedLinkedId ? String(resolvedLinkedId) : undefined,
      fullName,
      department,
      role,
      isAdminAccount,
    };
  }

  public async listPairingsForUser(
    requesterUserId: string,
    isAdmin: boolean
  ): Promise<Array<TelegramIdentityBinding & { senderId: string }>> {
    await this.ensureStateHydrated();
    const list: Array<TelegramIdentityBinding & { senderId: string }> = [];
    for (const [senderId, binding] of this.telegramIdentityBindings.entries()) {
      if (!binding?.verified) continue;
      const resolved = this.resolveDynamicBindingIdentity(binding);
      if (
        !isAdmin &&
        binding.userId !== requesterUserId &&
        resolved.linkedStaffUserId !== requesterUserId
      ) {
        continue;
      }
      list.push({
        ...binding,
        matchedName: resolved.fullName,
        linkedStaffUserId: resolved.linkedStaffUserId,
        department: resolved.department,
        role: resolved.role,
        senderId,
      });
    }
    list.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    return list;
  }

  public async revokePairing(
    senderId: string,
    requesterUserId: string,
    isAdmin: boolean
  ): Promise<{ ok: boolean; status?: number; error?: string }> {
    await this.ensureStateHydrated();
    const cleanId = String(senderId || "").trim();
    const existing = this.telegramIdentityBindings.get(cleanId);
    if (!existing) {
      return { ok: false, status: 404, error: "Không tìm thấy liên kết Telegram này." };
    }
    if (!isAdmin && existing.userId !== requesterUserId && existing.linkedStaffUserId !== requesterUserId) {
      return {
        ok: false,
        status: 403,
        error: "Bạn không có quyền hủy liên kết Telegram của tài khoản khác.",
      };
    }
    this.telegramIdentityBindings.delete(cleanId);
    await this.persistAssistantState();
    return { ok: true };
  }

  public resolveTelegramActor(
    senderId?: string | number,
    senderName?: string
  ): {
    isVerifiedTelegram: boolean;
    userId?: string;
    linkedStaffUserId?: string;
    fullName: string;
    accountName?: string;
    isAdminAccount?: boolean;
    department?: string;
    role?: string;
    binding?: TelegramIdentityBinding;
  } {
    const cleanId = senderId !== undefined && senderId !== null ? String(senderId).trim() : "";
    const binding = cleanId ? this.telegramIdentityBindings.get(cleanId) : undefined;
    if (binding && binding.verified === true) {
      const resolved = this.resolveDynamicBindingIdentity(binding);
      return {
        isVerifiedTelegram: true,
        userId: resolved.userId,
        linkedStaffUserId: resolved.linkedStaffUserId,
        fullName: resolved.fullName,
        accountName: resolved.accountName,
        isAdminAccount: resolved.isAdminAccount,
        department: resolved.department,
        role: resolved.role,
        binding: {
          ...binding,
          matchedName: resolved.fullName,
          linkedStaffUserId: resolved.linkedStaffUserId,
          department: resolved.department,
          role: resolved.role,
        },
      };
    }

    if (cleanId) {
      const { users, staffProfiles } = extractArraysFromLiveContext(this.liveContext);
      const explicitUser = users.find(
        (u: any) =>
          u?.status !== "Inactive" &&
          u?.telegramChatId &&
          String(u.telegramChatId).trim() === cleanId
      );
      if (explicitUser?.id) {
        const linkedStaff = explicitUser.linkedStaffUserId
          ? staffProfiles.find((s: any) => s?.userId === explicitUser.linkedStaffUserId)
          : undefined;
        return {
          isVerifiedTelegram: true,
          userId: String(explicitUser.id),
          linkedStaffUserId: String(linkedStaff?.userId || explicitUser.linkedStaffUserId || explicitUser.id),
          fullName: String(linkedStaff?.fullName || explicitUser.name || senderName || "Cán bộ CLS"),
          accountName: String(explicitUser.name || senderName || "Cán bộ CLS"),
          isAdminAccount: explicitUser.role === "Admin" || explicitUser.id === "USR-ADMIN",
          department: linkedStaff?.departmentSection || explicitUser.department,
          role: linkedStaff?.title || explicitUser.title || explicitUser.role,
          binding,
        };
      }
    }

    return {
      isVerifiedTelegram: false,
      userId: undefined,
      linkedStaffUserId: undefined,
      fullName: senderName || "Khách Telegram",
      binding,
    };
  }

  public getSenderIdentityBinding(senderId?: string | number) {
    if (senderId === undefined || senderId === null) return undefined;
    return this.telegramIdentityBindings.get(String(senderId).trim());
  }

  public clearSenderIdentityBinding(senderId?: string | number): boolean {
    if (senderId === undefined || senderId === null) return false;
    const existed = this.telegramIdentityBindings.delete(String(senderId).trim());
    if (existed) {
      void this.persistAssistantState();
    }
    return existed;
  }

  public getLearnedMemories(): LearnedMemoryEntry[] {
    return this.telegramLearnedMemories;
  }

  private addLearnedMemory(entry: LearnedMemoryEntry) {
    const clean = (entry.content || "").trim().replace(/\s+/g, " ");
    if (!clean || clean.length < 3) return;
    // Never pollute shared cross-user memory with personal identity bindings or honorific spoofing
    if (this.isUnsafeMemoryClaim(clean)) return;
    const normalized = clean.toLowerCase();
    if (this.telegramLearnedMemories.some((m) => m.content.trim().toLowerCase() === normalized)) {
      return;
    }
    this.telegramLearnedMemories = [
      {
        id: `TGMEM-${Date.now().toString().slice(-6)}`,
        category: entry.category || "fact",
        content: clean.slice(0, 400),
        source: "telegram" as const,
        createdAt: new Date().toLocaleString("sv-SE").replace("T", " ").slice(0, 16),
      },
      ...this.telegramLearnedMemories,
    ].slice(0, 40);
    void this.persistAssistantState();
  }

  private getMergedMemories(): LearnedMemoryEntry[] {
    const fromApp: LearnedMemoryEntry[] = Array.isArray(this.liveContext?.assistantMemory?.memories)
      ? this.liveContext.assistantMemory.memories
      : [];
    const seen = new Set<string>();
    const merged: LearnedMemoryEntry[] = [];
    for (const item of [...this.telegramLearnedMemories, ...fromApp]) {
      const clean = String(item?.content || "").trim();
      const key = clean.toLowerCase();
      if (!key || seen.has(key)) continue;
      if (this.isUnsafeMemoryClaim(clean)) continue;
      seen.add(key);
      merged.push(item);
    }
    return merged.slice(0, 50);
  }

  public configure(cfg: TelegramConfigInput, forceTakeover = false) {
    const incomingToken = this.normalizeBotToken(cfg.botToken);
    const effectiveToken = incomingToken || this.normalizeBotToken(process.env.TELEGRAM_BOT_TOKEN);
    const nextChatId = (cfg.defaultChatId || "").trim();
    const nextEnabled = Boolean(cfg.enabled && effectiveToken);

    const prevFingerprint = this.getTokenFingerprint();
    const tokenChanged = effectiveToken !== this.botToken;
    const enabledChanged = nextEnabled !== this.enabled;

    this.botToken = effectiveToken;
    this.defaultChatId = nextChatId;
    this.enabled = nextEnabled;

    if (tokenChanged) {
      if (prevFingerprint) {
        void releaseTelegramPollLease(prevFingerprint, this.instanceId);
      }
      this.botUsername = undefined;
      this.botFirstName = undefined;
      this.lastUpdateOffset = 0;
      this.lastError = undefined;
      this.reconnectingNotice = undefined;
      this.conflictDetected = false;
      this.pausedByUser = false;
      this.standbyMode = false;
      this.standbyHolder = undefined;
      this.webhookUrl = undefined;
      this.recentChats.clear();
    }

    if (enabledChanged && nextEnabled) {
      this.pausedByUser = false;
      this.conflictDetected = false;
      this.reconnectingNotice = undefined;
      this.lastError = undefined;
    }

    if (nextEnabled && effectiveToken && (tokenChanged || enabledChanged || forceTakeover)) {
      void this.syncBotMenuCommands(effectiveToken);
    }

    if (!this.enabled) {
      this.stopPolling();
      this.conflictDetected = false;
      this.standbyMode = false;
      this.standbyHolder = undefined;
      this.reconnectingNotice = undefined;
      const fp = this.getTokenFingerprint();
      if (fp) {
        void releaseTelegramPollLease(fp, this.instanceId);
      }
      return;
    }

    // Never interrupt an active or starting poll loop on routine sync-context / heartbeat calls
    if (!forceTakeover && !tokenChanged && !(enabledChanged && nextEnabled) && (this.pollingActive || this.startingPolling)) {
      return;
    }

    const blockedByGuard =
      this.pausedByUser || this.conflictDetected || this.standbyMode || Boolean(this.webhookUrl);

    if (
      forceTakeover ||
      tokenChanged ||
      (enabledChanged && nextEnabled) ||
      (!this.pollingActive && !this.startingPolling && !blockedByGuard)
    ) {
      this.pausedByUser = false;
      this.conflictDetected = false;
      this.standbyMode = false;
      this.standbyHolder = undefined;
      this.webhookUrl = undefined;
      this.reconnectingNotice = undefined;
      this.lastError = undefined;
      this.startPolling(forceTakeover);
    }
  }

  private resolveMode(): TelegramBotMode {
    if (!this.botToken) return "unconfigured";
    if (this.conflictDetected) return "conflict";
    if (this.pausedByUser || !this.enabled) return "paused";
    if (this.webhookUrl) return "webhook";
    if (this.standbyMode) return "standby";
    if (this.pollingActive || this.startingPolling) return "polling";
    return "paused";
  }

  public getStatus(): TelegramBotStatusSnapshot {
    return {
      configured: Boolean(this.botToken),
      enabled: this.enabled,
      pollingActive: this.pollingActive && !this.conflictDetected && !this.pausedByUser,
      startingPolling: this.startingPolling,
      reconnecting: Boolean(this.reconnectingNotice),
      reconnectingMessage: this.reconnectingNotice,
      conflictDetected: this.conflictDetected,
      pausedByUser: this.pausedByUser,
      standbyMode: this.standbyMode,
      standbyHolder: this.standbyHolder,
      webhookUrl: this.webhookUrl,
      mode: this.resolveMode(),
      instanceHost: this.instanceHost,
      botUsername: this.botUsername,
      botFirstName: this.botFirstName,
      lastPollAt: this.lastPollAt,
      lastMessageAt: this.lastMessageAt,
      lastSuccessfulSentAt: this.lastSuccessfulSentAt,
      totalAnswered: this.totalAnswered,
      hasLiveContext: Boolean(this.liveContext),
      contextUpdatedAt: this.contextUpdatedAt,
      lastError: this.lastError,
      nextConflictRetryAt: this.nextConflictRetryAt,
      autoRecovering: Boolean(
        this.conflictDetected && !this.pausedByUser && this.conflictRecoveryTimer
      ),
    };
  }

  public async waitForPollSettled(timeoutMs = 2600): Promise<TelegramBotStatusSnapshot> {
    const deadline = Date.now() + timeoutMs;
    while (this.startingPolling && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
    }
    return this.getStatus();
  }

  public getDeliveryConfig() {
    return {
      botToken: this.botToken,
      defaultChatId: this.defaultChatId,
      enabled: this.enabled,
      hostLabel: this.instanceHost,
    };
  }

  private async telegramApiCall(token: string, method: string, body?: any, signal?: AbortSignal) {
    if (!isValidTelegramBotToken(token)) {
      throw new Error("Telegram Bot Token không đúng định dạng hợp lệ.");
    }
    if (!/^[a-zA-Z0-9_]{2,64}$/.test(method)) {
      throw new Error("Phương thức Telegram API không hợp lệ.");
    }
    const url = `https://api.telegram.org/bot${token}/${method}`;
    const timeoutMs = method === "getUpdates" ? 35000 : 15000;
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        controller.abort();
      } else {
        signal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(url, {
        method: body ? "POST" : "GET",
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const data: any = await res.json();
      if (!res.ok || !data?.ok) {
        const errMsg = sanitizeTelegramErrorMessage(
          data?.description,
          `Telegram HTTP ${res.status}`
        );
        const err: any = new Error(errMsg);
        err.statusCode = data?.error_code || res.status;
        throw err;
      }
      return data.result;
    } catch (err: any) {
      if (err?.name === "AbortError" && !signal?.aborted) {
        throw new Error(`Telegram ${method} timeout sau ${Math.round(timeoutMs / 1000)}s`);
      }
      if (err instanceof Error) {
        const cleanMsg = sanitizeTelegramErrorMessage(err, `Lỗi kết nối Telegram (${method}).`);
        if (cleanMsg !== err.message) {
          const wrapped: any = new Error(cleanMsg);
          wrapped.statusCode = err && typeof (err as any).statusCode === "number" ? (err as any).statusCode : undefined;
          throw wrapped;
        }
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onCallerAbort);
      }
    }
  }

  private escapeHtml(text: string): string {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  private formatMarkdownToTelegramHtml(text: string): string {
    // Extract safe markdown links [title](https://...) before escaping
    const linkPlaceholders: Array<{ token: string; html: string }> = [];
    const withLinkTokens = String(text || "").replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      (_m, label, url) => {
        const safeUrl = sanitizeTelegramLinkUrl(url);
        if (!safeUrl) {
          return this.escapeHtml(label);
        }
        const token = `@@TGLINK_${linkPlaceholders.length}@@`;
        linkPlaceholders.push({
          token,
          html: `<a href="${safeUrl.replace(/"/g, "&quot;")}">${this.escapeHtml(label)}</a>`,
        });
        return token;
      }
    );

    let formatted = this.escapeHtml(withLinkTokens)
      .replace(/^#{1,4}\s+(.+)$/gm, "<b>$1</b>")
      .replace(/^(\s*)-\s+/gm, "$1• ")
      .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
      .replace(/`([^`\n]+)`/g, "<code>$1</code>")
      .replace(/(^|\s)_([^_\n]+?)_(?=\s|[.,;:!?)]|$)/gm, "$1<i>$2</i>");

    for (const lp of linkPlaceholders) {
      formatted = formatted.replace(lp.token, lp.html);
    }
    return formatted;
  }

  private splitTelegramMessage(text: string, maxLen = 3200): string[] {
    const clean = String(text || "");
    if (clean.length <= maxLen) return [clean];
    const chunks: string[] = [];
    let remaining = clean;
    while (remaining.length > 0) {
      if (remaining.length <= maxLen) {
        chunks.push(remaining);
        break;
      }
      let splitAt = remaining.lastIndexOf("\n\n", maxLen);
      if (splitAt < maxLen * 0.45) {
        splitAt = remaining.lastIndexOf("\n", maxLen);
      }
      if (splitAt < maxLen * 0.45) {
        splitAt = remaining.lastIndexOf(" ", maxLen);
      }
      if (splitAt < maxLen * 0.35) {
        splitAt = maxLen;
      }
      chunks.push(remaining.slice(0, splitAt).trimEnd());
      remaining = remaining.slice(splitAt).trimStart();
    }
    return chunks.filter((c) => c.length > 0);
  }

  public async sendMessage(
    chatId: string | number,
    rawText: string,
    tokenOverride?: string,
    extraParams?: { reply_markup?: any; reply_to_message_id?: number }
  ): Promise<{ messageCount: number }> {
    const token = tokenOverride || this.botToken;
    if (!token) throw new Error("Thiếu Telegram Bot Token");

    // Chunk raw markdown FIRST along natural line/section boundaries so HTML tags never split mid-tag
    const rawChunks = this.splitTelegramMessage(rawText, 3200);
    let sentCount = 0;

    for (let i = 0; i < rawChunks.length; i++) {
      const rawChunk = rawChunks[i];
      const isLastRaw = i === rawChunks.length - 1;
      const htmlBody = this.formatMarkdownToTelegramHtml(rawChunk);
      const safeHtmlChunks =
        htmlBody.length > 4000
          ? this.splitTelegramMessage(rawChunk, 2400).map((c) => this.formatMarkdownToTelegramHtml(c))
          : [htmlBody];

      for (let j = 0; j < safeHtmlChunks.length; j++) {
        const chunk = safeHtmlChunks[j];
        const isLast = isLastRaw && j === safeHtmlChunks.length - 1;
        const tailParams = isLast && extraParams ? extraParams : {};
        try {
          await this.telegramApiCall(token, "sendMessage", {
            chat_id: chatId,
            text: chunk,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            ...tailParams,
          });
          sentCount += 1;
        } catch {
          // Fallback plain text if Telegram rejects any HTML formatting
          await this.telegramApiCall(token, "sendMessage", {
            chat_id: chatId,
            text: chunk.replace(/<\/?(b|i|code|a|pre|u|s)[^>]*>/g, ""),
            disable_web_page_preview: true,
            ...tailParams,
          });
          sentCount += 1;
        }
      }
    }

    if (sentCount > 0) {
      this.lastSuccessfulSentAt = new Date().toISOString();
      this.lastError = undefined;
    }

    return { messageCount: sentCount };
  }

  public getBotMenuCommands() {
    return [
      { command: "giaoban", description: "Báo cáo giao ban đầy đủ" },
      { command: "tomtat", description: "Tóm tắt số liệu & lịch nghỉ" },
      { command: "xacthuc", description: "Xác thực OTP tài khoản Web" },
      { command: "nho", description: "Ghi nhớ quy ước chung của khoa" },
      { command: "toi", description: "Xem trạng thái liên kết cá nhân" },
      { command: "help", description: "Xem hướng dẫn sử dụng" },
    ];
  }

  private async syncBotMenuCommands(token: string) {
    const commands = this.getBotMenuCommands();
    await Promise.allSettled([
      this.telegramApiCall(token, "deleteMyCommands", {
        scope: { type: "all_private_chats" },
      }),
      this.telegramApiCall(token, "deleteMyCommands", {
        scope: { type: "all_group_chats" },
      }),
    ]);
    await this.telegramApiCall(token, "setMyCommands", {
      commands,
    });
  }

  private getPendingKey(chatId: string | number, senderId?: string | number): string {
    return `${String(chatId)}:${senderId !== undefined ? String(senderId) : "anon"}`;
  }

  private setPendingMenuCommand(
    chatId: string | number,
    senderId: string | number | undefined,
    command: "giaoban" | "tomtat" | "nho"
  ) {
    const key = this.getPendingKey(chatId, senderId);
    if (this.pendingMenuCommands.has(key)) {
      this.pendingMenuCommands.delete(key);
    }
    this.pendingMenuCommands.set(key, {
      command,
      expiresAt: Date.now() + 3 * 60 * 1000,
    });
    while (this.pendingMenuCommands.size > 300) {
      const oldestKey = this.pendingMenuCommands.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingMenuCommands.delete(oldestKey);
    }
  }

  private peekPendingMenuCommand(
    chatId: string | number,
    senderId?: string | number
  ): "giaoban" | "tomtat" | "nho" | null {
    const key = this.getPendingKey(chatId, senderId);
    const entry = this.pendingMenuCommands.get(key);
    if (!entry) return null;
    if (entry.expiresAt < Date.now()) {
      this.pendingMenuCommands.delete(key);
      return null;
    }
    return entry.command;
  }

  private consumePendingMenuCommand(
    chatId: string | number,
    senderId?: string | number
  ): "giaoban" | "tomtat" | "nho" | null {
    const cmd = this.peekPendingMenuCommand(chatId, senderId);
    if (cmd) {
      this.pendingMenuCommands.delete(this.getPendingKey(chatId, senderId));
    }
    return cmd;
  }

  private clearPendingMenuCommand(chatId: string | number, senderId?: string | number) {
    this.pendingMenuCommands.delete(this.getPendingKey(chatId, senderId));
  }

  public async testConnection(tokenInput?: string, testChatId?: string) {
    const token = this.normalizeBotToken(tokenInput) || this.botToken;
    if (!token) {
      throw new Error("Vui lòng nhập Telegram Bot Token trước khi kiểm tra.");
    }

    const me = await this.telegramApiCall(token, "getMe");
    this.botUsername = me.username;
    this.botFirstName = me.first_name;
    this.lastError = undefined;

    await this.syncBotMenuCommands(token).catch(() => {});

    let messageSent = false;
    const targetChatId = (testChatId || this.defaultChatId || "").trim();
    if (targetChatId) {
      const ctxStatus = this.liveContext
        ? `Đã kết nối dữ liệu thực tế (${this.liveContext?.caseReports?.monthlyTotals?.length || 0} tháng báo cáo, ${this.liveContext?.equipment?.totalCount || 0} thiết bị, ${this.liveContext?.rooms?.roomsCount || 0} phòng) + tra cứu Internet.`
        : "Đã sẵn sàng tra cứu Internet và đang chờ đồng bộ ảnh dữ liệu từ trình duyệt.";

      await this.sendMessage(
        targetChatId,
        `🤖 **Trợ Lý Ảo CLS WorkHub (@${me.username}) đã sẵn sàng!**\n${ctxStatus}\n\nBạn có thể hỏi bất kỳ điều gì từ số liệu khoa đến kiến thức y khoa / thời sự (VD: "Báo cáo chi tiết số liệu ngày 16?", "Máy nào sắp hết hạn bảo trì?", "Quy định mới về kiểm chuẩn xét nghiệm?").\nHoặc dùng /nho <nội dung> để dạy tôi ghi nhớ quy ước của khoa.`,
        token
      );
      messageSent = true;
    }

    return {
      botUsername: me.username,
      botFirstName: me.first_name,
      messageSent,
      targetChatId,
    };
  }

  public async detectRecentChats(tokenInput?: string) {
    const token = this.normalizeBotToken(tokenInput) || this.botToken;
    if (!token) {
      throw new Error("Vui lòng nhập Telegram Bot Token trước khi dò Chat ID.");
    }

    const isSameConfiguredBot = token === this.botToken;
    if (isSameConfiguredBot && this.pollingActive && this.recentChats.size > 0) {
      return Array.from(this.recentChats.values()).sort((a, b) =>
        b.lastSeenAt.localeCompare(a.lastSeenAt)
      );
    }
    if (isSameConfiguredBot && this.standbyMode) {
      if (this.recentChats.size > 0) {
        return Array.from(this.recentChats.values()).sort((a, b) =>
          b.lastSeenAt.localeCompare(a.lastSeenAt)
        );
      }
      throw new Error(
        `Phiên bản khác (${this.standbyHolder || "máy chủ chính"}) đang giữ quyền lắng nghe Bot. Hãy bấm "Chuyển quyền Polling về đây" hoặc thao tác trên phiên bản chính để dò Chat ID mà không gây trùng lặp.`
      );
    }

    try {
      const me = await this.telegramApiCall(token, "getMe");
      if (isSameConfiguredBot) {
        this.botUsername = me.username;
        this.botFirstName = me.first_name;
      }
    } catch (err: any) {
      const code = err?.statusCode;
      if (code === 401 || code === 404) {
        throw new Error(
          "Telegram Bot Token không hợp lệ (lỗi 401/404). Vui lòng sao chép đúng Token từ @BotFather."
        );
      }
      throw new Error(`Không thể kết nối Telegram với Bot Token này: ${err?.message || "Lỗi mạng"}`);
    }

    const wasPollingSameToken = isSameConfiguredBot && (this.pollingActive || this.startingPolling);
    if (wasPollingSameToken) {
      this.stopPolling();
      await new Promise((r) => setTimeout(r, 1200));
    }

    try {
      await this.telegramApiCall(token, "deleteWebhook", {
        drop_pending_updates: false,
      }).catch(() => {});

      let updates: any[] = [];
      try {
        updates = await this.telegramApiCall(token, "getUpdates", {
          limit: 50,
          timeout: 0,
          allowed_updates: [
            "message",
            "edited_message",
            "channel_post",
            "callback_query",
            "my_chat_member",
            "chat_member",
          ],
        });
      } catch (err: any) {
        if (err?.statusCode === 409) {
          await new Promise((r) => setTimeout(r, 1200));
          try {
            updates = await this.telegramApiCall(token, "getUpdates", {
              limit: 50,
              timeout: 0,
              allowed_updates: ["message", "edited_message", "channel_post", "my_chat_member", "chat_member"],
            });
          } catch (retryErr: any) {
            if (isSameConfiguredBot && this.recentChats.size > 0) {
              return Array.from(this.recentChats.values()).sort((a, b) =>
                b.lastSeenAt.localeCompare(a.lastSeenAt)
              );
            }
            if (retryErr?.statusCode === 409) {
              throw new Error(
                "Bot Token này đang có một kết nối lấy tin (getUpdates) khác đang chạy cùng lúc (lỗi 409 Conflict). Hãy đóng ứng dụng/tab khác đang dùng chung Bot Token hoặc thử lại sau vài giây."
              );
            }
            throw retryErr;
          }
        } else {
          throw err;
        }
      }

      if (Array.isArray(updates)) {
        for (const upd of updates) {
          const chatHolder =
            upd?.message ||
            upd?.edited_message ||
            upd?.channel_post ||
            upd?.my_chat_member ||
            upd?.chat_member;
          if (chatHolder?.chat) {
            this.recordChatFromMessage(chatHolder);
          }
        }
      }
    } finally {
      if (wasPollingSameToken && this.enabled && this.botToken && !this.pausedByUser && !this.conflictDetected) {
        this.startPolling(false);
      }
    }

    return Array.from(this.recentChats.values()).sort((a, b) =>
      b.lastSeenAt.localeCompare(a.lastSeenAt)
    );
  }

  public async verifyBotExclusivity(tokenInput?: string): Promise<TelegramExclusivityReport> {
    const token = this.normalizeBotToken(tokenInput) || this.botToken;
    if (!token) {
      throw new Error("Vui lòng nhập hoặc lưu Telegram Bot Token trước khi kiểm tra.");
    }

    const me = await this.telegramApiCall(token, "getMe");
    const isSameConfiguredBot = token === this.botToken;
    if (isSameConfiguredBot) {
      this.botUsername = me.username;
      this.botFirstName = me.first_name;
    }

    const webhookInfo = await this.telegramApiCall(token, "getWebhookInfo").catch(() => null);
    const webhookUrl = typeof webhookInfo?.url === "string" ? webhookInfo.url.trim() : "";
    const pendingUpdateCount = Number(webhookInfo?.pending_update_count || 0);

    const tokenHash = this.getTokenFingerprint(token);
    const leaseInfo = await getTelegramPollLeaseInfo(tokenHash);
    const leaseHeldByThisInstance = Boolean(
      leaseInfo.active && leaseInfo.holderInstanceId === this.instanceId
    );

    if (webhookUrl) {
      return {
        checkedAt: new Date().toISOString(),
        botId: me.id,
        botUsername: me.username,
        botFirstName: me.first_name,
        isExclusive: false,
        statusCode: "EXTERNAL_WEBHOOK",
        summary: `Bot @${me.username} đang trỏ Webhook ra ngoài tại ${webhookUrl}. Nếu đây không phải máy chủ của bạn, hãy bấm Kết nối lại hoặc tạo/thu hồi Token mới qua @BotFather.`,
        webhookUrl,
        pendingUpdateCount,
        externalListenerDetected: true,
        leaseSupported: leaseInfo.supported,
        leaseHolderHost: leaseInfo.holderLabel,
        leaseHeldByThisInstance,
      };
    }

    if (
      this.standbyMode &&
      leaseInfo.active &&
      !leaseHeldByThisInstance &&
      leaseInfo.holderLabel &&
      leaseInfo.holderLabel !== this.instanceHost
    ) {
      return {
        checkedAt: new Date().toISOString(),
        botId: me.id,
        botUsername: me.username,
        botFirstName: me.first_name,
        isExclusive: false,
        statusCode: "EXTERNAL_POLLING",
        summary: `Phiên bản khác (${leaseInfo.holderLabel}) đang giữ quyền lắng nghe Bot @${me.username}. Nếu muốn dùng tại đây, hãy bấm "Chiếm quyền & Kết nối lại tại đây".`,
        webhookUrl: "",
        pendingUpdateCount,
        externalListenerDetected: true,
        leaseSupported: leaseInfo.supported,
        leaseHolderHost: leaseInfo.holderLabel,
        leaseHeldByThisInstance: false,
      };
    }

    const wasPollingSameToken = isSameConfiguredBot && (this.pollingActive || this.startingPolling);
    const wasSameHostStandby =
      isSameConfiguredBot &&
      this.standbyMode &&
      (!this.standbyHolder || this.standbyHolder === this.instanceHost);
    if (wasPollingSameToken) {
      this.stopPolling();
      if (tokenHash) {
        await releaseTelegramPollLease(tokenHash, this.instanceId);
      }
      await new Promise((r) => setTimeout(r, 1200));
    }

    let externalListenerDetected = false;
    let transientClearedOwnSocket = false;
    const waitSteps = wasPollingSameToken ? [0, 3500, 5500] : [0, 2500];

    try {
      for (let i = 0; i < waitSteps.length; i++) {
        if (waitSteps[i] > 0) {
          await new Promise((r) => setTimeout(r, waitSteps[i]));
        }
        try {
          await this.telegramApiCall(token, "getUpdates", {
            offset: this.lastUpdateOffset || undefined,
            limit: 1,
            timeout: 2,
            allowed_updates: [
              "message",
              "edited_message",
              "channel_post",
              "callback_query",
              "my_chat_member",
            ],
          });
          externalListenerDetected = false;
          transientClearedOwnSocket = true;
          break;
        } catch (err: any) {
          if (err?.statusCode === 409) {
            externalListenerDetected = true;
            continue;
          }
          throw err;
        }
      }
    } finally {
      if (
        isSameConfiguredBot &&
        this.enabled &&
        this.botToken &&
        !this.pausedByUser &&
        (wasPollingSameToken ||
          ((this.conflictDetected || wasSameHostStandby) && !externalListenerDetected && transientClearedOwnSocket))
      ) {
        this.conflictDetected = false;
        this.standbyMode = false;
        this.standbyHolder = undefined;
        this.reconnectingNotice = undefined;
        this.lastError = undefined;
        this.startPolling(true);
        await this.waitForPollSettled(2500);
      }
    }

    if (externalListenerDetected) {
      const otherHost =
        leaseInfo.active && !leaseHeldByThisInstance ? leaseInfo.holderLabel : undefined;
      return {
        checkedAt: new Date().toISOString(),
        botId: me.id,
        botUsername: me.username,
        botFirstName: me.first_name,
        isExclusive: false,
        statusCode: "EXTERNAL_POLLING",
        summary: otherHost
          ? `Phát hiện phiên bản khác (${otherHost}) của ứng dụng đang giữ quyền lắng nghe getUpdates cho @${me.username}.`
          : `Phát hiện có một tiến trình/ứng dụng khác bên ngoài đang gọi getUpdates bằng Token của @${me.username}. Để cắt đứt hoàn toàn mọi ứng dụng ngoài, hãy vào @BotFather chạy /revoke để đổi Token mới.`,
        webhookUrl: "",
        pendingUpdateCount,
        externalListenerDetected: true,
        leaseSupported: leaseInfo.supported,
        leaseHolderHost: leaseInfo.holderLabel,
        leaseHeldByThisInstance,
      };
    }

    const updatedLease = await getTelegramPollLeaseInfo(tokenHash);
    return {
      checkedAt: new Date().toISOString(),
      botId: me.id,
      botUsername: me.username,
      botFirstName: me.first_name,
      isExclusive: true,
      statusCode: "EXCLUSIVE",
      summary: `Đã kiểm tra trực tiếp trên Telegram API: Không có Webhook ngoài và không có ứng dụng nào khác đang lắng nghe @${me.username}. Bot đang dùng riêng cho ứng dụng hiện tại.`,
      webhookUrl: "",
      pendingUpdateCount,
      externalListenerDetected: false,
      leaseSupported: updatedLease.supported,
      leaseHolderHost: updatedLease.holderLabel || this.instanceHost,
      leaseHeldByThisInstance: Boolean(
        updatedLease.active && updatedLease.holderInstanceId === this.instanceId
      ),
    };
  }

  public async handleIncomingUpdate(update: any): Promise<void> {
    if (!update || typeof update !== "object") return;
    const updateId = Number(update.update_id);
    if (updateId && this.processedUpdateIds.has(updateId)) return;
    if (updateId) {
      this.processedUpdateIds.add(updateId);
      if (this.processedUpdateIds.size > 500) {
        const first = this.processedUpdateIds.values().next().value;
        if (first !== undefined) this.processedUpdateIds.delete(first);
      }
    }

    const anyChatHolder =
      update.message ||
      update.edited_message ||
      update.channel_post ||
      update.callback_query?.message ||
      update.my_chat_member ||
      update.chat_member;
    if (anyChatHolder?.chat) {
      this.recordChatFromMessage(anyChatHolder);
    }

    if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query, updateId);
      return;
    }

    const message = update.message || update.edited_message;
    const rawBody = message?.text ?? message?.caption;
    if (!message || !rawBody || message.from?.is_bot) return;

    const chatId = message.chat?.id;
    const senderId = message.from?.id;
    const chatType = message.chat?.type || "private";
    const senderName =
      [message.from?.first_name, message.from?.last_name].filter(Boolean).join(" ") ||
      message.from?.username ||
      "Cán bộ CLS";
    const rawText = String(rawBody || "").trim();
    if (!chatId || !rawText) return;

    const isCommand = rawText.startsWith("/");
    const botMention = this.botUsername ? `@${this.botUsername.toLowerCase()}` : "";
    const mentionsBot = botMention ? rawText.toLowerCase().includes(botMention) : false;
    const isReplyToBot = Boolean(
      message.reply_to_message?.from?.is_bot &&
        (!this.botUsername ||
          message.reply_to_message?.from?.username?.toLowerCase() === this.botUsername.toLowerCase())
    );
    const hasActivePending = Boolean(this.peekPendingMenuCommand(chatId, senderId));

    if (chatType !== "private" && !isCommand && !mentionsBot && !isReplyToBot && !hasActivePending) {
      return;
    }

    if (updateId) {
      const claimed = await claimTelegramUpdateOnce(
        this.getTokenFingerprint(),
        updateId,
        chatId,
        message?.message_id
      );
      if (!claimed) {
        return;
      }
    }

    this.lastMessageAt = new Date().toISOString();

    let typingTimer: NodeJS.Timeout | null = null;
    try {
      await this.ensureStateHydrated();

      const cleanText = botMention
        ? rawText.replace(new RegExp(`@${this.botUsername}`, "ig"), "").trim()
        : rawText;

      if (/^\/?(huy|cancel)(?:@\S+)?$/i.test(cleanText)) {
        this.clearPendingMenuCommand(chatId, senderId);
        await this.sendMessage(chatId, "❌ Đã hủy thao tác vừa chọn.", undefined, {
          reply_markup: { remove_keyboard: true },
        });
        return;
      }

      if (/^\/(huy_lienket|unlink)(?:@\S+)?$/i.test(cleanText)) {
        this.clearPendingMenuCommand(chatId, senderId);
        const removed = this.clearSenderIdentityBinding(senderId);
        await this.sendMessage(
          chatId,
          removed
            ? `🔓 Đã hủy liên kết xác thực Telegram cho ID \`${senderId}\`. Để liên kết lại, hãy tạo mã OTP mới trên ứng dụng Web (Cài đặt → Telegram) và nhắn \`/xacthuc <MÃ_OTP>\`.`
            : `ℹ️ Tài khoản Telegram ID \`${senderId}\` hiện chưa có liên kết nào được xác thực.`
        );
        this.totalAnswered += 1;
        return;
      }

      const xacthucMatch = cleanText.match(/^\/(xacthuc|link)(?:@\S+)?(?:\s+([\s\S]+))?$/i);
      if (xacthucMatch) {
        this.clearPendingMenuCommand(chatId, senderId);
        const codeArg = (xacthucMatch[2] || "").trim();
        if (!codeArg) {
          await this.sendMessage(
            chatId,
            `🔐 **Xác thực tài khoản Telegram 2 bước (OTP)**\n` +
              `1. Đăng nhập ứng dụng Web **CLS WorkHub**, mở **Cài đặt → Telegram → Xác thực tài khoản Telegram cá nhân**.\n` +
              `2. Bấm **"Tạo mã xác thực OTP"** (mã có hiệu lực 10 phút, dùng 1 lần).\n` +
              `3. Nhắn cho tôi tại đây: \`/xacthuc <MÃ_OTP>\` (nên thực hiện trong chat riêng 1-1 với bot).`
          );
          this.totalAnswered += 1;
          return;
        }

        const redeem = await this.redeemPairingCode(codeArg, {
          senderId: senderId ?? chatId,
          telegramUsername: message.from?.username,
          telegramDisplayName: senderName,
        });
        if (redeem.ok === false) {
          await this.sendMessage(chatId, `⚠️ ${redeem.reason}`);
          this.totalAnswered += 1;
          return;
        }

        const unitNote =
          chatType === "private" && redeem.binding.department
            ? `\n• Đơn vị / Bộ phận: ${redeem.binding.department}`
            : "";
        const roleNote =
          chatType === "private" && redeem.binding.role
            ? `\n• Chức danh: ${redeem.binding.role}`
            : "";
        const resolvedAfterRedeem = this.resolveTelegramActor(senderId ?? chatId, senderName);
        const adminUnlinkedTip =
          resolvedAfterRedeem.isAdminAccount &&
          (!resolvedAfterRedeem.linkedStaffUserId ||
            resolvedAfterRedeem.linkedStaffUserId === resolvedAfterRedeem.userId)
            ? `\n\n💡 Lưu ý cho Admin: Tài khoản của bạn chưa gắn với hồ sơ nhân viên cụ thể. Hãy mở **Cài đặt → Cài Đặt Telegram Bot** (hoặc **Cấu Hình Hệ Thống**) để chọn tên của bạn, giúp Bot tra cứu phép năm và chấm công cá nhân chính xác.`
            : "";
        await this.sendMessage(
          chatId,
          `✅ **Xác thực tài khoản Telegram thành công!**\n` +
            `• Tài khoản Telegram: **${senderName}** (ID \`${senderId ?? chatId}\`)\n` +
            `• Đã liên kết chính thức với hồ sơ: **${redeem.binding.matchedName || redeem.binding.fullName}**${roleNote}${unitNote}\n\n` +
            `🔒 Hệ thống đã áp dụng đúng quyền truy cập RBAC theo tài khoản Web của bạn. Nhắn \`/toi\` để kiểm tra lại bất cứ lúc nào.${adminUnlinkedTip}`
        );
        this.totalAnswered += 1;
        return;
      }

      const toiMatch = cleanText.match(/^\/(toi|me)(?:@\S+)?(?:\s+([\s\S]+))?$/i);
      if (toiMatch) {
        this.clearPendingMenuCommand(chatId, senderId);
        const param = (toiMatch[2] || "").trim();
        if (param) {
          await this.sendMessage(
            chatId,
            `🔒 **Yêu cầu xác thực OTP bảo mật**\n` +
              `Bot không còn cho phép tự khai báo họ tên qua tin nhắn để tránh mạo danh hồ sơ.\n\n` +
              `👉 Vui lòng mở **Cài đặt → Cài Đặt Telegram Bot** trong ứng dụng Web CLS WorkHub để tạo mã OTP và gửi \`/xacthuc <MÃ_OTP>\`.`
          );
          this.totalAnswered += 1;
          return;
        }
        const actorInfo = this.resolveTelegramActor(senderId, senderName);
        const hasSeparateLinkedStaff = Boolean(
          actorInfo.linkedStaffUserId &&
            actorInfo.userId &&
            actorInfo.linkedStaffUserId !== actorInfo.userId
        );
        const adminNeedStaffBindTip =
          actorInfo.isVerifiedTelegram &&
          actorInfo.isAdminAccount &&
          !hasSeparateLinkedStaff
            ? `\n💡 Gợi ý Admin: Bạn chưa gắn tài khoản Admin với hồ sơ nhân viên nào — hãy chọn tên của bạn tại **Cài đặt → Cài Đặt Telegram Bot** (hoặc **Phân Quyền Hệ Thống**) trên Web App.\n`
            : "";
        await this.sendMessage(
          chatId,
          actorInfo.isVerifiedTelegram
            ? `👤 **Thông tin tài khoản đã xác thực:**\n` +
                `• Telegram: **${senderName}** (ID \`${senderId}\`)\n` +
                `${
                  hasSeparateLinkedStaff && actorInfo.accountName
                    ? `• Tài khoản Web: **${actorInfo.accountName}** (${actorInfo.userId})\n• Hồ sơ nhân viên gắn kết: **${actorInfo.fullName}**${actorInfo.role ? ` (${actorInfo.role})` : ""}\n`
                    : `• Hồ sơ Web liên kết: **${actorInfo.fullName}**${actorInfo.role ? ` (${actorInfo.role})` : ""}\n`
                }` +
                `${actorInfo.department ? `• Đơn vị: ${actorInfo.department}\n` : ""}` +
                `• Trạng thái: ✅ **Đã xác thực OTP / Hệ thống**\n` +
                `${adminNeedStaffBindTip}\n` +
                `Dùng \`/huy_lienket\` để gỡ liên kết hoặc tạo mã OTP mới trên Web rồi gửi \`/xacthuc <MÃ_OTP>\` để đổi tài khoản.`
            : `🔒 Tài khoản Telegram **${senderName}** (ID \`${senderId}\`) **chưa được xác thực**.\n\n` +
                `• Hiện tại bạn chỉ xem được số liệu tổng hợp chung toàn khoa và tài liệu SOP.\n` +
                `• Để mở tra cứu cá nhân & đúng phạm vi phân quyền của bạn, hãy mở **Cài đặt → Cài Đặt Telegram Bot** trên ứng dụng Web để tạo mã OTP, sau đó nhắn \`/xacthuc <MÃ_OTP>\`.`
        );
        this.totalAnswered += 1;
        return;
      }

      if (/^\/(start|help)(?:@\S+)?(?:\s|$)/i.test(cleanText)) {
        this.clearPendingMenuCommand(chatId, senderId);
        const botTag = this.botUsername ? `@${this.botUsername}` : "@ten_bot";
        const helpMsg =
          `🏥 **Trợ Lý Ảo Thông Minh Khoa Cận Lâm Sàng (CLS WorkHub)**\n` +
          `Tôi kết nối trực tiếp **toàn bộ phân hệ ứng dụng** theo đúng phân quyền RBAC tài khoản của bạn.\n\n` +
          `📌 **Lệnh nhanh:**\n` +
          `• /xacthuc <MÃ_OTP> — Liên kết bảo mật Telegram với tài khoản Web (tạo mã tại Cài đặt → Telegram)\n` +
          `• /toi — Kiểm tra trạng thái xác thực & phạm vi quyền tài khoản của bạn\n` +
          `• /huy_lienket — Gỡ liên kết Telegram khỏi tài khoản Web\n` +
          `• /tomtat — Báo cáo số liệu kỹ thuật kèm công việc & người nghỉ vắn tắt (VD: /tomtat 22/11)\n` +
          `• /giaoban — Giao ban đầy đủ chi tiết toàn khoa & đánh giá tổng hợp\n` +
          `• /nho <quy ước> — Ghi nhớ quy ước chung của khoa\n\n` +
          `💬 **Đặt câu hỏi trực tiếp:**\n` +
          `• Chat riêng (sau khi \`/xacthuc\`): hỏi phép năm, lịch trực, công việc, thiết bị theo đúng quyền hạn.\n` +
          `• Nhóm chat: tag ${botTag} kèm câu hỏi hoặc reply tin nhắn của trợ lý (ẩn thông tin nhân sự nhạy cảm).`;
        await this.sendMessage(chatId, helpMsg, undefined, {
          reply_markup: { remove_keyboard: true },
        });
        this.totalAnswered += 1;
        return;
      }

      // Check bare menu commands FIRST before sending AI typing actions
      const nhoMatch = cleanText.match(/^\/(nho|remember)(?:@\S+)?(?:\s+([\s\S]+))?$/i);
      if (nhoMatch) {
        const memo = (nhoMatch[2] || "").trim();
        if (!memo) {
          this.setPendingMenuCommand(chatId, senderId, "nho");
          await this.sendMessage(
            chatId,
            "🧠 **Bạn đã chọn lệnh `/nho`**\nHãy nhập **quy ước chung của khoa** để Trợ lý ghi nhớ (VD: `Ưu tiên báo trước thiết bị sắp hết hạn hiệu chuẩn 30 ngày`) rồi nhấn **Gửi đi** (hoặc bấm Hủy):",
            undefined,
            {
              reply_markup: {
                inline_keyboard: [[{ text: "❌ Hủy bỏ", callback_data: "cmd:cancel" }]],
              },
            }
          );
          return;
        }
        this.clearPendingMenuCommand(chatId, senderId);
        if (this.isUnsafeMemoryClaim(memo)) {
          await this.sendMessage(
            chatId,
            `🔒 **Không hỗ trợ khai báo danh tính hoặc danh xưng cá nhân qua \`/nho\`**\n` +
              `Lệnh \`/nho\` chỉ dùng cho quy ước chuyên môn chung của khoa.\n\n` +
              `👉 Để liên kết tài khoản cá nhân, hãy tạo mã OTP trên Web (**Cài đặt → Telegram**) và nhắn \`/xacthuc <MÃ_OTP>\`.`
          );
          this.totalAnswered += 1;
          return;
        }
        const memoActor = this.resolveTelegramActor(senderId, senderName);
        if (!memoActor.isVerifiedTelegram || !memoActor.userId) {
          await this.sendMessage(
            chatId,
            `🔒 Vui lòng xác thực tài khoản qua \`/xacthuc <MÃ_OTP>\` trước khi lưu ghi nhớ cá nhân.`
          );
          return;
        }
        await addUserMemory({
          userId: memoActor.userId,
          content: memo,
          category: "rule",
          source: "telegram",
          scope: "personal",
          verifiedStatus: "unverified_note",
        });
        await this.sendMessage(
          chatId,
          `✅ **Đã ghi nhớ riêng cho tài khoản ${memoActor.fullName}!** Tôi sẽ áp dụng lưu ý này trong các lần tư vấn sau của bạn:\n• "${memo}"`
        );
        this.totalAnswered += 1;
        return;
      }

      const bareGiaobanMatch = cleanText.match(/^\/giaoban(?:@\S+)?(?:\s+([\s\S]+))?$/i);
      if (bareGiaobanMatch && !(bareGiaobanMatch[1] || "").trim()) {
        this.setPendingMenuCommand(chatId, senderId, "giaoban");
        await this.sendMessage(
          chatId,
          "📋 **Xác nhận lệnh `/giaoban`**\nBấm nút **Gửi đi** bên dưới để xác nhận phát báo cáo giao ban hôm nay, hoặc nhắn ngày cụ thể (VD: `22/11`) rồi nhấn **Gửi đi**:",
          undefined,
          {
            reply_to_message_id: message.message_id,
            reply_markup: {
              inline_keyboard: [
                [
                  { text: "✅ Gửi đi (Hôm nay)", callback_data: "cmd:exec:giaoban" },
                  { text: "📅 Hôm qua", callback_data: "cmd:exec:giaoban_yesterday" },
                ],
                [{ text: "❌ Hủy bỏ", callback_data: "cmd:cancel" }],
              ],
            },
          }
        );
        return;
      }

      const bareTomtatMatch = cleanText.match(/^\/tomtat(?:@\S+)?(?:\s+([\s\S]+))?$/i);
      if (bareTomtatMatch && !(bareTomtatMatch[1] || "").trim()) {
        this.setPendingMenuCommand(chatId, senderId, "tomtat");
        await this.sendMessage(
          chatId,
          "📊 **Xác nhận lệnh `/tomtat`**\nBấm nút **Gửi đi** bên dưới để gửi báo cáo số liệu kèm công việc & người nghỉ vắn tắt, hoặc nhắn ngày cụ thể (VD: `22/11`) rồi nhấn **Gửi đi**:",
          undefined,
          {
            reply_to_message_id: message.message_id,
            reply_markup: {
              inline_keyboard: [
                [
                  { text: "✅ Gửi đi", callback_data: "cmd:exec:tomtat" },
                  { text: "📅 Hôm qua", callback_data: "cmd:exec:tomtat_yesterday" },
                ],
                [{ text: "❌ Hủy bỏ", callback_data: "cmd:cancel" }],
              ],
            },
          }
        );
        return;
      }

      const askMatch = cleanText.match(/^\/(hoi|ask|web)(?:@\S+)?(?:\s+([\s\S]+))?$/i);
      if (askMatch && !(askMatch[2] || "").trim()) {
        this.clearPendingMenuCommand(chatId, senderId);
        await this.sendMessage(
          chatId,
          "💬 Bạn có thể **nhắn trực tiếp câu hỏi** luôn tại đây (hoặc tag tên bot trong nhóm chat) mà không cần chọn lệnh `/hoi`.",
          undefined,
          { reply_markup: { remove_keyboard: true } }
        );
        return;
      }

      // If user clicked /nho or /giaoban from menu earlier and now typed the follow-up value + pressed Send
      const pendingCmd = !isCommand ? this.consumePendingMenuCommand(chatId, senderId) : null;
      if (!isCommand && pendingCmd === "nho") {
        if (this.isUnsafeMemoryClaim(cleanText)) {
          await this.sendMessage(
            chatId,
            `🔒 **Không hỗ trợ khai báo danh tính hoặc danh xưng cá nhân qua \`/nho\`**\n` +
              `Vui lòng tạo mã OTP trên ứng dụng Web (**Cài đặt → Telegram**) và nhắn \`/xacthuc <MÃ_OTP>\` để xác thực bảo mật.`
          );
          this.totalAnswered += 1;
          return;
        }
        const memoActor = this.resolveTelegramActor(senderId, senderName);
        if (!memoActor.isVerifiedTelegram || !memoActor.userId) {
          await this.sendMessage(
            chatId,
            `🔒 Vui lòng xác thực tài khoản qua \`/xacthuc <MÃ_OTP>\` trước khi lưu ghi nhớ cá nhân.`
          );
          return;
        }
        await addUserMemory({
          userId: memoActor.userId,
          content: cleanText,
          category: "rule",
          source: "telegram",
          scope: "personal",
          verifiedStatus: "unverified_note",
        });
        await this.sendMessage(
          chatId,
          `✅ **Đã ghi nhớ riêng cho tài khoản ${memoActor.fullName}!** Tôi sẽ áp dụng lưu ý này trong các lần tư vấn sau của bạn:\n• "${cleanText}"`
        );
        this.totalAnswered += 1;
        return;
      }

      // Reject spoofable pure self-introduction ("Tôi là ...", "Tên tôi là ...") — require OTP pairing
      if (!isCommand && senderId !== undefined) {
        const naturalDecl = this.extractIdentityDeclaration(cleanText);
        if (naturalDecl && !naturalDecl.hasFollowUpQuestion) {
          await this.sendMessage(
            chatId,
            `🔒 **Yêu cầu xác thực OTP bảo mật**\n` +
              `Bot không tự liên kết danh tính chỉ qua tin nhắn khai báo tên.\n` +
              `👉 Hãy mở **Cài đặt → Telegram** trong ứng dụng Web CLS WorkHub để tạo mã OTP (hiệu lực 10 phút) và nhắn \`/xacthuc <MÃ_OTP>\` tại đây.`
          );
          this.totalAnswered += 1;
          return;
        }
      }

      if (isCommand) {
        this.clearPendingMenuCommand(chatId, senderId);
      }

      const sendTyping = () =>
        this.telegramApiCall(this.botToken, "sendChatAction", {
          chat_id: chatId,
          action: "typing",
        }).catch(() => {});

      await sendTyping();
      typingTimer = setInterval(() => {
        void sendTyping();
      }, 4500);

      const actorInfo = this.resolveTelegramActor(senderId, senderName);
      const isOfficialDefaultChat =
        Boolean(this.defaultChatId) && String(chatId) === String(this.defaultChatId).trim();

      const buildScopedInteractiveContext = () => {
        if (!this.liveContext) return this.liveContext;
        const { rooms, departments, staffProfiles, users } = extractArraysFromLiveContext(this.liveContext);
        const scope = buildAiActorScopeFromInputs({
          channel: "telegram",
          userId: actorInfo.userId,
          userName: actorInfo.fullName,
          linkedStaffUserId: actorInfo.linkedStaffUserId,
          isVerifiedTelegram: actorInfo.isVerifiedTelegram,
          chatType: String(chatType || "private"),
          users,
          staffProfiles,
          departments,
          rooms,
        });
        return filterLiveContextByScope(this.liveContext, scope);
      };

      const looksLikeBriefingDateParam =
        /^\s*(?:ngày\s*)?\d{1,2}(?:\s*[\/\-]\s*\d{1,2}(?:\s*[\/\-]\s*\d{2,4})?)?\s*$/i.test(
          cleanText
        ) || /^(?:hôm nay|hom nay|hôm qua|hom qua|sáng nay|sang nay)$/i.test(cleanText);

      if (
        (!isCommand && pendingCmd === "tomtat" && looksLikeBriefingDateParam) ||
        bareTomtatMatch
      ) {
        const effectiveQuery =
          !isCommand && pendingCmd === "tomtat" && looksLikeBriefingDateParam
            ? `/tomtat ${cleanText}`
            : cleanText;
        const { generateCompactSummaryReport } = await import("./scheduledAlerts");
        const allowFullDetail = actorInfo.isVerifiedTelegram || isOfficialDefaultChat;
        const report = await generateCompactSummaryReport({
          queryText: effectiveQuery,
          liveContext: allowFullDetail ? this.liveContext : buildScopedInteractiveContext(),
          contentFilters: allowFullDetail
            ? undefined
            : { includeServices: true, includeTasks: false, includeLeaves: false },
        });
        await this.sendMessage(chatId, report.telegramMarkdown);
        this.totalAnswered += 1;
        this.lastError = undefined;
        return;
      }

      if (
        (!isCommand && pendingCmd === "giaoban" && looksLikeBriefingDateParam) ||
        bareGiaobanMatch ||
        isBriefingStatsRequest(cleanText)
      ) {
        const allowFullDetail = actorInfo.isVerifiedTelegram || isOfficialDefaultChat;
        if (!allowFullDetail) {
          await this.sendMessage(
            chatId,
            `🔒 **Báo cáo Giao ban toàn diện (/giaoban) yêu cầu xác thực tài khoản**\n` +
              `• Hiện tại tài khoản Telegram của bạn chưa được liên kết OTP nên chỉ dùng được lệnh \`/tomtat\` cho số liệu chung.\n` +
              `• Vui lòng tạo mã OTP tại **Cài đặt → Telegram** trên ứng dụng Web và gửi \`/xacthuc <MÃ_OTP>\` để mở đầy đủ \`/giaoban\`.`
          );
          this.totalAnswered += 1;
          return;
        }
        const effectiveQuery =
          !isCommand && pendingCmd === "giaoban" && looksLikeBriefingDateParam
            ? `/giaoban ${cleanText}`
            : cleanText;
        const { generateInteractiveBriefingReport } = await import("./scheduledAlerts");
        const report = await generateInteractiveBriefingReport({
          queryText: effectiveQuery,
          liveContext: buildScopedInteractiveContext(),
        });
        await this.sendMessage(chatId, report.telegramMarkdown);
        this.totalAnswered += 1;
        this.lastError = undefined;
        return;
      }

      let question = cleanText;
      if (askMatch) {
        question = (askMatch[2] || "").trim();
      }

      const historyKey = String(chatId);
      const prevHistory = this.chatHistories.get(historyKey) || [];

      const scopedUserMemories =
        actorInfo.isVerifiedTelegram && actorInfo.userId
          ? (await listUserMemories(actorInfo.userId, { includeDepartmentRules: true }).catch(() => [])).map(
              (m) => ({
                id: m.id,
                category: m.category,
                content: m.content,
                source: m.source as any,
                createdAt: m.createdAt,
              })
            )
          : [];

      const result = await askHospitalAssistant({
        question,
        history: prevHistory,
        liveContext: this.liveContext,
        learnedMemories: scopedUserMemories,
        useWebSearch: this.liveContext?.assistantMemory?.webSearchEnabled !== false,
        userName: actorInfo.isVerifiedTelegram ? actorInfo.fullName : senderName,
        channel: "telegram",
        actorContext: {
          userId: actorInfo.isVerifiedTelegram ? actorInfo.userId : undefined,
          userName: actorInfo.isVerifiedTelegram ? actorInfo.fullName : senderName,
          linkedStaffUserId: actorInfo.isVerifiedTelegram ? actorInfo.linkedStaffUserId : undefined,
          boundFullName: actorInfo.isVerifiedTelegram ? actorInfo.fullName : undefined,
          boundUserId: actorInfo.isVerifiedTelegram ? actorInfo.userId : undefined,
          isVerifiedTelegram: actorInfo.isVerifiedTelegram,
          telegramSenderId: senderId !== undefined && senderId !== null ? String(senderId) : undefined,
          telegramUsername: message.from?.username ? String(message.from.username) : undefined,
          telegramChatId: String(chatId),
          chatType: String(chatType || "private"),
        },
      });

      const safeNewMemory =
        result.newlyLearnedMemory && !this.isUnsafeMemoryClaim(result.newlyLearnedMemory.content)
          ? result.newlyLearnedMemory
          : undefined;
      if (safeNewMemory && actorInfo.isVerifiedTelegram && actorInfo.userId) {
        await addUserMemory({
          userId: actorInfo.userId,
          content: safeNewMemory.content,
          category: safeNewMemory.category,
          source: "telegram",
          scope: "personal",
          verifiedStatus: "unverified_note",
        }).catch(() => {});
      }

      const updatedHistory = [
        ...prevHistory,
        { sender: "user" as const, content: question },
        { sender: "assistant" as const, content: result.answer },
      ].slice(-8);
      if (this.chatHistories.has(historyKey)) {
        this.chatHistories.delete(historyKey);
      }
      this.chatHistories.set(historyKey, updatedHistory);
      while (this.chatHistories.size > 200) {
        const oldestHistoryKey = this.chatHistories.keys().next().value;
        if (oldestHistoryKey === undefined) break;
        this.chatHistories.delete(oldestHistoryKey);
      }

      const webLinksBlock =
        result.webSources && result.webSources.length > 0
          ? `\n\n🌐 **Tham khảo Internet:**\n` +
            result.webSources
              .slice(0, 4)
              .map((w) => `• [${w.title}](${w.uri})`)
              .join("\n")
          : "";

      const sourcesLine =
        result.dataSourcesUsed.length > 0
          ? `\n\n📂 Nguồn: ${result.dataSourcesUsed.join(", ")}`
          : "";

      const learnedBanner =
        safeNewMemory && actorInfo.isVerifiedTelegram
          ? `\n\n🧠 _Đã ghi nhớ thêm: "${safeNewMemory.content}"_`
          : "";

      await this.sendMessage(chatId, `${result.answer}${webLinksBlock}${learnedBanner}${sourcesLine}`);
      this.totalAnswered += 1;
      this.lastError = undefined;
    } catch (err: any) {
      console.error("[TelegramBot] handleIncomingUpdate error:", err);
      this.lastError = err?.message || "Lỗi xử lý tin nhắn Telegram";
      await this.sendMessage(
        chatId,
        `Xin lỗi ${senderName}, tôi vừa gặp sự cố kỹ thuật tạm thời khi xử lý yêu cầu (${this.lastError}). Bạn vui lòng thử gửi lại câu hỏi sau ít giây nhé.`
      ).catch(() => {});
    } finally {
      if (typingTimer) clearInterval(typingTimer);
    }
  }

  private async handleCallbackQuery(callbackQuery: any, updateId?: number): Promise<void> {
    const callbackId = callbackQuery?.id;
    const data = String(callbackQuery?.data || "").trim();
    const message = callbackQuery?.message;
    const chatId = message?.chat?.id;
    const messageId = message?.message_id;
    const senderId = callbackQuery?.from?.id;
    const senderName =
      [callbackQuery?.from?.first_name, callbackQuery?.from?.last_name]
        .filter(Boolean)
        .join(" ") ||
      callbackQuery?.from?.username ||
      "Cán bộ CLS";

    const answerCallback = (text?: string) =>
      this.telegramApiCall(this.botToken, "answerCallbackQuery", {
        callback_query_id: callbackId,
        ...(text ? { text } : {}),
      }).catch(() => {});

    if (!chatId || !data) {
      await answerCallback();
      return;
    }

    if (updateId) {
      const claimed = await claimTelegramUpdateOnce(
        this.getTokenFingerprint(),
        updateId,
        chatId,
        messageId
      );
      if (!claimed) {
        await answerCallback();
        return;
      }
    }

    if (data === "cmd:cancel") {
      this.clearPendingMenuCommand(chatId, senderId);
      await answerCallback("Đã hủy lệnh");
      if (messageId) {
        await this.telegramApiCall(this.botToken, "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: "❌ Đã hủy thao tác vừa chọn.",
        }).catch(() => {});
      }
      return;
    }

    if (
      data === "cmd:exec:giaoban" ||
      data === "cmd:exec:giaoban_yesterday" ||
      data === "cmd:exec:tomtat" ||
      data === "cmd:exec:tomtat_yesterday"
    ) {
      this.clearPendingMenuCommand(chatId, senderId);
      await this.ensureStateHydrated();
      const actorInfo = this.resolveTelegramActor(senderId, senderName);
      const chatType = String(message?.chat?.type || "private");
      const isOfficialDefaultChat =
        Boolean(this.defaultChatId) && String(chatId) === String(this.defaultChatId).trim();
      const allowFullDetail = actorInfo.isVerifiedTelegram || isOfficialDefaultChat;

      if ((data === "cmd:exec:giaoban" || data === "cmd:exec:giaoban_yesterday") && !allowFullDetail) {
        await answerCallback("Cần xác thực OTP (/xacthuc)");
        await this.sendMessage(
          chatId,
          `🔒 Vui lòng tạo mã OTP trong ứng dụng Web (**Cài đặt → Telegram**) và nhắn \`/xacthuc <MÃ_OTP>\` trước khi xem báo cáo \`/giaoban\`.`
        ).catch(() => {});
        return;
      }

      await answerCallback("Đang tổng hợp báo cáo...");
      if (messageId) {
        const label =
          data === "cmd:exec:giaoban"
            ? "✅ Đã xác nhận gửi Báo cáo Giao ban đầy đủ & đánh giá."
            : data === "cmd:exec:giaoban_yesterday"
            ? "✅ Đã xác nhận gửi Báo cáo Giao ban chi tiết hôm qua."
            : data === "cmd:exec:tomtat_yesterday"
            ? "✅ Đã xác nhận gửi Báo cáo tóm tắt số liệu hôm qua."
            : "✅ Đã xác nhận gửi Báo cáo số liệu kèm công việc & người nghỉ vắn tắt.";
        await this.telegramApiCall(this.botToken, "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: label,
        }).catch(() => {});
      }

      const buildScopedCtx = () => {
        if (!this.liveContext) return this.liveContext;
        const { rooms, departments, staffProfiles, users } = extractArraysFromLiveContext(this.liveContext);
        const scope = buildAiActorScopeFromInputs({
          channel: "telegram",
          userId: actorInfo.userId,
          userName: actorInfo.fullName,
          linkedStaffUserId: actorInfo.linkedStaffUserId,
          isVerifiedTelegram: actorInfo.isVerifiedTelegram,
          chatType,
          users,
          staffProfiles,
          departments,
          rooms,
        });
        return filterLiveContextByScope(this.liveContext, scope);
      };

      let typingTimer: NodeJS.Timeout | null = null;
      try {
        const sendTyping = () =>
          this.telegramApiCall(this.botToken, "sendChatAction", {
            chat_id: chatId,
            action: "typing",
          }).catch(() => {});
        await sendTyping();
        typingTimer = setInterval(() => {
          void sendTyping();
        }, 4500);

        if (data === "cmd:exec:giaoban" || data === "cmd:exec:giaoban_yesterday") {
          const { generateInteractiveBriefingReport } = await import("./scheduledAlerts");
          const queryText =
            data === "cmd:exec:giaoban_yesterday" ? "/giaoban hôm qua" : "/giaoban";
          const report = await generateInteractiveBriefingReport({
            queryText,
            liveContext: buildScopedCtx(),
          });
          await this.sendMessage(chatId, report.telegramMarkdown);
          this.totalAnswered += 1;
          this.lastError = undefined;
        } else {
          const { generateCompactSummaryReport } = await import("./scheduledAlerts");
          const queryText =
            data === "cmd:exec:tomtat_yesterday" ? "/tomtat hôm qua" : "/tomtat";
          const report = await generateCompactSummaryReport({
            queryText,
            liveContext: allowFullDetail ? this.liveContext : buildScopedCtx(),
            contentFilters: allowFullDetail
              ? undefined
              : { includeServices: true, includeTasks: false, includeLeaves: false },
          });
          await this.sendMessage(chatId, report.telegramMarkdown);
          this.totalAnswered += 1;
          this.lastError = undefined;
        }
      } catch (err: any) {
        this.lastError = err?.message || "Lỗi xử lý xác nhận lệnh Telegram";
        await this.sendMessage(
          chatId,
          `Xin lỗi ${senderName}, tôi gặp lỗi khi xử lý lệnh (${this.lastError}).`
        ).catch(() => {});
      } finally {
        if (typingTimer) clearInterval(typingTimer);
      }
      return;
    }

    await answerCallback();
  }

  private clearStandbyTimer() {
    if (this.standbyTimer) {
      clearTimeout(this.standbyTimer);
      this.standbyTimer = null;
    }
  }

  private clearConflictRecoveryTimer() {
    if (this.conflictRecoveryTimer) {
      clearTimeout(this.conflictRecoveryTimer);
      this.conflictRecoveryTimer = null;
    }
    this.nextConflictRetryAt = undefined;
  }

  private clearLeaseHeartbeatTimer() {
    if (this.leaseHeartbeatTimer) {
      clearInterval(this.leaseHeartbeatTimer);
      this.leaseHeartbeatTimer = null;
    }
  }

  private yieldToRemoteWinner(holderLabel?: string) {
    this.stopPolling();
    this.conflictDetected = false;
    this.standbyMode = true;
    this.standbyHolder = holderLabel || "Phiên bản máy chủ khác";
    this.reconnectingNotice = undefined;
    this.lastError = undefined;
    this.scheduleStandbyCheck(this.pollLoopGeneration);
  }

  private startLeaseHeartbeat(gen: number, tokenHash: string) {
    this.clearLeaseHeartbeatTimer();
    if (!tokenHash) return;

    this.leaseHeartbeatTimer = setInterval(() => {
      if (gen !== this.pollLoopGeneration || !this.enabled || !this.botToken || this.pausedByUser) {
        this.clearLeaseHeartbeatTimer();
        return;
      }
      void renewTelegramPollLease(tokenHash, this.instanceId, this.instanceHost, 45000).then(
        (res) => {
          if (gen !== this.pollLoopGeneration) return;
          if (!res.acquired) {
            this.yieldToRemoteWinner(res.holderLabel);
          }
        }
      );
    }, 5000);
    this.leaseHeartbeatTimer.unref?.();
  }

  private enqueueChatUpdate(update: any) {
    const chatId = String(
      update?.message?.chat?.id ||
        update?.edited_message?.chat?.id ||
        update?.channel_post?.chat?.id ||
        update?.callback_query?.message?.chat?.id ||
        "global"
    );
    const prev = this.chatWorkerChains.get(chatId) || Promise.resolve();
    const next = prev
      .then(() => this.handleIncomingUpdate(update))
      .catch((err) => {
        console.error("[TelegramBot] Async chat worker error:", err);
      })
      .finally(() => {
        if (this.chatWorkerChains.get(chatId) === next) {
          this.chatWorkerChains.delete(chatId);
        }
      });
    this.chatWorkerChains.set(chatId, next);
  }

  private scheduleConflictRecovery(gen: number, delayMs = 30000) {
    this.clearConflictRecoveryTimer();
    if (!this.enabled || !this.botToken || this.pausedByUser) return;

    this.nextConflictRetryAt = new Date(Date.now() + delayMs).toISOString();
    this.conflictRecoveryTimer = setTimeout(() => {
      this.conflictRecoveryTimer = null;
      this.nextConflictRetryAt = undefined;
      if (gen !== this.pollLoopGeneration || !this.enabled || !this.botToken || this.pausedByUser) {
        return;
      }
      this.conflictDetected = false;
      this.reconnectingNotice = "Đang tự động thử kết nối lại Telegram polling...";
      this.lastError = undefined;
      this.startPolling(false);
    }, delayMs);
    this.conflictRecoveryTimer.unref?.();
  }

  private scheduleStandbyCheck(gen: number, delayMs?: number) {
    this.clearStandbyTimer();
    if (!this.enabled || !this.botToken || this.pausedByUser) return;

    const isSameHostStale = Boolean(this.standbyHolder && this.standbyHolder === this.instanceHost);
    const effectiveDelay = typeof delayMs === "number" ? delayMs : isSameHostStale ? 3500 : 20000;

    this.standbyTimer = setTimeout(async () => {
      if (gen !== this.pollLoopGeneration || !this.enabled || !this.botToken || this.pausedByUser) {
        return;
      }
      const fp = this.getTokenFingerprint();
      const lease = await acquireTelegramPollLease(fp, this.instanceId, this.instanceHost, 45000, false);
      if (gen !== this.pollLoopGeneration || !this.enabled || !this.botToken || this.pausedByUser) {
        return;
      }
      if (lease.acquired) {
        this.standbyMode = false;
        this.standbyHolder = undefined;
        this.startPolling(false);
      } else {
        this.standbyHolder = lease.holderLabel || this.standbyHolder;
        this.scheduleStandbyCheck(gen);
      }
    }, effectiveDelay);
    this.standbyTimer.unref?.();
  }

  private async abortableSleep(ms: number, gen: number): Promise<boolean> {
    if (gen !== this.pollLoopGeneration) return false;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.sleepCancel = null;
        resolve(gen === this.pollLoopGeneration);
      }, ms);
      this.sleepCancel = () => {
        clearTimeout(timer);
        this.sleepCancel = null;
        resolve(false);
      };
    });
  }

  private stopPolling() {
    this.pollLoopGeneration += 1;
    this.pollingActive = false;
    this.startingPolling = false;
    this.clearStandbyTimer();
    this.clearConflictRecoveryTimer();
    this.clearLeaseHeartbeatTimer();
    if (this.sleepCancel) {
      this.sleepCancel();
      this.sleepCancel = null;
    }
    if (this.pollAbortController) {
      this.pollAbortController.abort();
      this.pollAbortController = null;
    }
  }

  public async pausePolling(): Promise<TelegramBotStatusSnapshot> {
    this.pausedByUser = true;
    this.conflictDetected = false;
    this.standbyMode = false;
    this.standbyHolder = undefined;
    this.reconnectingNotice = undefined;
    this.lastError = undefined;
    this.stopPolling();
    const fp = this.getTokenFingerprint();
    if (fp) {
      await releaseTelegramPollLease(fp, this.instanceId);
    }
    return this.getStatus();
  }

  public async retryPolling(forceTakeover = true): Promise<TelegramBotStatusSnapshot> {
    if (!this.botToken) {
      throw new Error("Chưa cấu hình Telegram Bot Token.");
    }
    this.enabled = true;
    this.pausedByUser = false;
    this.conflictDetected = false;
    this.standbyMode = false;
    this.standbyHolder = undefined;
    this.webhookUrl = undefined;
    this.reconnectingNotice = undefined;
    this.lastError = undefined;

    this.startPolling(forceTakeover);
    return this.waitForPollSettled(3200);
  }

  public async shutdown(): Promise<void> {
    this.stopPolling();
    if (this.unsubscribeTakeover) {
      this.unsubscribeTakeover();
      this.unsubscribeTakeover = null;
    }
    const fp = this.getTokenFingerprint();
    if (fp) {
      await releaseTelegramPollLease(fp, this.instanceId);
    }
  }

  private startPolling(forceTakeover = false) {
    this.stopPolling();
    if (!this.botToken || !this.enabled || this.pausedByUser) return;

    const myGen = ++this.pollLoopGeneration;
    const tokenSnapshot = this.botToken;
    const tokenHash = this.getTokenFingerprint(tokenSnapshot);
    this.startingPolling = true;

    const runLoop = async () => {
      try {
        // 1. Coordinate single active poller across instances sharing Postgres DB
        const lease = await acquireTelegramPollLease(
          tokenHash,
          this.instanceId,
          this.instanceHost,
          45000,
          forceTakeover
        );
        if (myGen !== this.pollLoopGeneration) return;

        if (!lease.acquired) {
          this.startingPolling = false;
          this.pollingActive = false;
          this.standbyMode = true;
          this.standbyHolder = lease.holderLabel || "Phiên bản máy chủ khác";
          this.conflictDetected = false;
          this.reconnectingNotice = undefined;
          this.lastError = undefined;
          this.scheduleStandbyCheck(myGen);
          return;
        }

        // Start 5s independent heartbeat immediately so slow Gemini responses NEVER let the lease expire
        this.startLeaseHeartbeat(myGen, tokenHash);

        // Give the displaced peer instance a brief moment to abort its getUpdates socket via pg_notify
        if (lease.tookOverFromInstanceId) {
          this.reconnectingNotice = `Đang chuyển quyền lắng nghe từ ${lease.tookOverFromHost || "phiên bản khác"} về máy chủ này...`;
          const ok = await this.abortableSleep(1500, myGen);
          if (!ok || myGen !== this.pollLoopGeneration) return;
        }

        // Hydrate persisted update offset so restarts never drop or duplicate messages
        if (this.lastUpdateOffset === 0 && tokenHash) {
          const savedOffset = await loadTelegramUpdateOffsetFromDb(tokenHash);
          if (myGen !== this.pollLoopGeneration) return;
          if (savedOffset > this.lastUpdateOffset) {
            this.lastUpdateOffset = savedOffset;
          }
        }

        // 2. Verify token & check webhook status
        const me = await this.telegramApiCall(tokenSnapshot, "getMe");
        if (myGen !== this.pollLoopGeneration) return;
        this.botUsername = me.username;
        this.botFirstName = me.first_name;

        await this.syncBotMenuCommands(tokenSnapshot).catch(() => {});
        if (myGen !== this.pollLoopGeneration) return;

        const webhookInfo = await this.telegramApiCall(tokenSnapshot, "getWebhookInfo").catch(() => null);
        if (myGen !== this.pollLoopGeneration) return;

        const activeWebhookUrl = typeof webhookInfo?.url === "string" ? webhookInfo.url.trim() : "";
        if (activeWebhookUrl && !forceTakeover) {
          this.startingPolling = false;
          this.webhookUrl = activeWebhookUrl;
          this.pollingActive = false;
          this.conflictDetected = false;
          this.standbyMode = false;
          this.reconnectingNotice = undefined;
          this.lastError = undefined;
          this.clearLeaseHeartbeatTimer();
          await releaseTelegramPollLease(tokenHash, this.instanceId);
          return;
        }

        if (activeWebhookUrl || forceTakeover) {
          await this.telegramApiCall(tokenSnapshot, "deleteWebhook", {
            drop_pending_updates: false,
          }).catch(() => {});
          if (myGen !== this.pollLoopGeneration) return;
        }

        this.webhookUrl = undefined;
        this.standbyMode = false;
        this.standbyHolder = undefined;
        this.conflictDetected = false;
        this.clearConflictRecoveryTimer();
        this.reconnectingNotice = undefined;
        this.lastError = undefined;
        this.startingPolling = false;
        this.pollingActive = true;
      } catch (err: any) {
        if (myGen !== this.pollLoopGeneration) return;
        this.startingPolling = false;
        this.pollingActive = false;
        this.reconnectingNotice = undefined;
        this.lastError = `Token không hợp lệ hoặc mất kết nối Telegram: ${err?.message || "Unknown"}`;
        this.clearLeaseHeartbeatTimer();
        await releaseTelegramPollLease(tokenHash, this.instanceId);
        // Retry automatically on transient network glitches
        this.scheduleConflictRecovery(myGen, 25000);
        return;
      }

      let consecutiveConflicts = 0;
      let isFirstProbe = true;
      const CONFLICT_BACKOFF_MS = [1500, 2500, 3500, 4500, 6000, 7000];
      const MAX_TRANSIENT_CONFLICTS = CONFLICT_BACKOFF_MS.length;

      while (myGen === this.pollLoopGeneration && this.enabled && this.botToken === tokenSnapshot && !this.pausedByUser) {
        try {
          this.pollAbortController = new AbortController();
          this.lastPollAt = new Date().toISOString();

          const pollTimeoutSec = isFirstProbe ? 1 : 8;
          isFirstProbe = false;

          const url = `https://api.telegram.org/bot${tokenSnapshot}/getUpdates?offset=${
            this.lastUpdateOffset
          }&timeout=${pollTimeoutSec}&allowed_updates=${encodeURIComponent(
            JSON.stringify([
              "message",
              "edited_message",
              "channel_post",
              "callback_query",
              "my_chat_member",
            ])
          )}`;

          const res = await fetch(url, { signal: this.pollAbortController.signal });
          const payload: any = await res.json();

          if (myGen !== this.pollLoopGeneration) break;

          if (!res.ok || !payload?.ok) {
            const errCode = payload?.error_code || res.status;

            if (errCode === 409) {
              // Confirm immediately whether another instance legitimately holds the DB lease
              const currentLease = await getTelegramPollLeaseInfo(tokenHash);
              if (myGen !== this.pollLoopGeneration) break;
              if (currentLease.active && currentLease.holderInstanceId !== this.instanceId) {
                this.yieldToRemoteWinner(currentLease.holderLabel);
                break;
              }

              consecutiveConflicts += 1;
              if (consecutiveConflicts <= MAX_TRANSIENT_CONFLICTS) {
                this.reconnectingNotice = `Đang chờ phiên getUpdates cũ đóng hoàn toàn (${consecutiveConflicts}/${MAX_TRANSIENT_CONFLICTS})...`;
                this.lastError = undefined;
                const waitMs = CONFLICT_BACKOFF_MS[consecutiveConflicts - 1] || 5000;
                const shouldContinue = await this.abortableSleep(waitMs, myGen);
                if (!shouldContinue) break;
                continue;
              }

              // Persistent external 409 Conflict -> halt polling cleanly AND schedule automatic retry
              this.pollingActive = false;
              this.conflictDetected = true;
              this.standbyMode = false;
              this.reconnectingNotice = undefined;
              this.lastError = `Phát hiện một ứng dụng/tiến trình bên ngoài khác đang gọi getUpdates bằng chung Token${
                this.botUsername ? ` (@${this.botUsername})` : ""
              }. Hệ thống đã tạm dừng để tránh xung đột 409 và tự động kiểm tra lại sau 30 giây.`;
              this.clearLeaseHeartbeatTimer();
              await releaseTelegramPollLease(tokenHash, this.instanceId);
              this.scheduleConflictRecovery(myGen, 30000);
              break;
            }

            if (errCode === 401 || errCode === 404) {
              this.pollingActive = false;
              this.reconnectingNotice = undefined;
              this.lastError = "Telegram Bot Token không hợp lệ hoặc đã bị thu hồi (401/404).";
              this.clearLeaseHeartbeatTimer();
              await releaseTelegramPollLease(tokenHash, this.instanceId);
              break;
            }

            this.lastError = payload?.description || `Telegram Poll HTTP ${res.status}`;
            const shouldContinue = await this.abortableSleep(4000, myGen);
            if (!shouldContinue) break;
            continue;
          }

          consecutiveConflicts = 0;
          this.conflictDetected = false;
          this.clearConflictRecoveryTimer();
          this.reconnectingNotice = undefined;
          this.pollingActive = true;
          this.lastError = undefined;
          const updates = Array.isArray(payload.result) ? payload.result : [];
          for (const upd of updates) {
            if (upd.update_id >= this.lastUpdateOffset) {
              this.lastUpdateOffset = upd.update_id + 1;
              await saveTelegramUpdateOffsetToDb(tokenHash, this.lastUpdateOffset);
            }
            // Run AI replies in non-blocking per-chat workers so poll loop & lease heartbeat never stall
            this.enqueueChatUpdate(upd);
          }
        } catch (err: any) {
          if (err?.name === "AbortError" || myGen !== this.pollLoopGeneration) {
            break;
          }
          this.lastError = sanitizeTelegramErrorMessage(
            err,
            "Mất kết nối tạm thời khi lắng nghe Telegram"
          );
          const shouldContinue = await this.abortableSleep(4000, myGen);
          if (!shouldContinue) break;
        }
      }

      if (myGen === this.pollLoopGeneration) {
        this.startingPolling = false;
        this.pollingActive = false;
        this.clearLeaseHeartbeatTimer();
      }
    };

    void runLoop();
  }
}

export function verifyTelegramWebhookRequest(params: {
  configuredSecret?: string;
  providedHeader?: string;
}): { valid: true } | { valid: false; status: number; error: string } {
  const expectedSecret = (params.configuredSecret || "").trim();
  if (!expectedSecret) {
    return {
      valid: false,
      status: 503,
      error: "Webhook is disabled because TELEGRAM_WEBHOOK_SECRET is not configured",
    };
  }
  const provided = (params.providedHeader || "").trim();
  if (!provided) {
    return {
      valid: false,
      status: 401,
      error: "Missing webhook secret",
    };
  }
  const expectedDigest = crypto.createHash("sha256").update(expectedSecret, "utf8").digest();
  const providedDigest = crypto.createHash("sha256").update(provided, "utf8").digest();
  if (!crypto.timingSafeEqual(expectedDigest, providedDigest)) {
    return {
      valid: false,
      status: 401,
      error: "Invalid webhook secret",
    };
  }
  return { valid: true };
}

const TELEGRAM_BOT_TOKEN_RE = /^\d{5,16}:[A-Za-z0-9_-]{20,80}$/;

export function isValidTelegramBotToken(raw?: string): boolean {
  const clean = String(raw || "")
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/^bot(?=\d+:)/i, "")
    .trim();
  return TELEGRAM_BOT_TOKEN_RE.test(clean);
}

export function sanitizeTelegramLinkUrl(rawUrl?: string): string | null {
  const clean = String(rawUrl || "").replace(/[\u0000-\u001F\u007F]/g, "").trim();
  if (!clean || clean.length > 1000) return null;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function sanitizeTelegramErrorMessage(
  err: unknown,
  fallback = "Lỗi kết nối Telegram Bot."
): string {
  const raw =
    typeof err === "string"
      ? err
      : typeof (err as { message?: unknown })?.message === "string"
        ? (err as { message: string }).message
        : "";
  const trimmed = raw.replace(/[\u0000-\u001F\u007F]/g, " ").trim();
  if (!trimmed) return fallback;
  const redacted = trimmed.replace(/\bbot\d{5,16}:[A-Za-z0-9_-]{10,120}/gi, "bot[REDACTED]");
  if (/(SELECT|INSERT|UPDATE|DELETE|relation\s+"|column\s+"|ECONN|at\s+\S+\.(ts|js|cjs):\d+)/i.test(redacted)) {
    return fallback;
  }
  return redacted.slice(0, 220);
}

export const telegramManager = new TelegramAssistantManager();

