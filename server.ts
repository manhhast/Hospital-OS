import crypto from "crypto";
import express from "express";
import http from "http";
import path from "path";
import dotenv from "dotenv";
import { ThinkingLevel } from "@google/genai";
import {
  BUILTIN_SOP_KB,
  askHospitalAssistant,
  generateDetailedMeetingMinutes,
  generateGeminiResponse,
  generateLiveMorningBriefing,
  getGeminiClient,
} from "./server/assistantEngine";
import {
  sanitizeTelegramErrorMessage,
  telegramManager,
  verifyTelegramWebhookRequest,
} from "./server/telegramBot";
import { searchHospitalDocumentsAndBlobs } from "./server/ai/documentExtractor";
import {
  buildAiActorScopeFromInputs,
  canActorViewEquipmentOrRoom,
  extractArraysFromLiveContext,
  filterLiveContextByScope,
} from "./server/ai/rbacFilter";
import { buildProactiveOperationalInsights } from "./server/ai/dataAccessLayer";
import {
  addUserMemory,
  deleteUserMemory,
  getUserAiPreferences,
  listFeedbackAnalytics,
  listUserMemories,
  recordAiFeedback,
  saveUserAiPreferences,
  updateUserMemory,
  type AiFeedbackRating,
} from "./server/ai/userMemoryStore";
import {
  canSessionUpdateGlobalContext,
  consumeFixedWindowRateLimit,
  isPostgresConfigured,
  isSessionSystemAdmin,
  loadStoredTelegramSettingsFromDb,
  mergeSheetConfigIntoSettingsDbIfMissing,
  registerPostgresSyncRoutes,
  requireAdminAuth,
  requireAppAuth,
  resolvePgRequestActor,
  resolveTrustedClientIp,
  sanitizePublicServerError,
  saveTelegramConfigToDb,
  setDbFailoverAlertNotifier,
  startDbFailoverMonitor,
  startDbIncrementalSyncEngine,
  stopDbFailoverMonitor,
  stopDbIncrementalSyncEngine,
  triggerDbIncrementalSyncCatchUp,
} from "./server/postgresSync";
import {
  registerScheduledAlertRoutes,
  startScheduledAlertsEngine,
  stopScheduledAlertsEngine,
  triggerScheduledAlertsCatchUp,
} from "./server/scheduledAlerts";
import { registerAttendanceRoutes } from "./server/attendanceStore";
import { registerWeeklyRosterRoutes } from "./server/weeklyRosterStore";
import { registerReportSheetProxyRoutes } from "./server/reportSheetProxy";
import {
  registerLeaveSheetRoutes,
  startLeaveSheetAutoSyncEngine,
  stopLeaveSheetAutoSyncEngine,
  triggerLeaveSheetAutoSyncCatchUp,
} from "./server/leaveSheetStore";
import { getStaticAssetCacheHeaders } from "./src/utils/pwaConfig";
import { createJsonCompressionAndTelemetryMiddleware } from "./server/dataTransferMonitor";

function getRequestHostLabel(req: express.Request): string {
  const fwd = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const host = String(req.get("host") || "").trim();
  return fwd || host;
}

dotenv.config();

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
  if (
    req.path.startsWith("/api/") &&
    !req.path.startsWith("/api/files/") &&
    req.path !== "/api/db/stream"
  ) {
    res.setHeader("Cache-Control", "no-store, private");
    res.setHeader("Pragma", "no-cache");
  }
  next();
});
app.use(createJsonCompressionAndTelemetryMiddleware());
app.use(express.json({ limit: "24mb" }));

const aiEndpointRateTracker = new Map<string, { count: number; resetAt: number }>();
const AI_RATE_LIMIT_MAX = 30;
const AI_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const aiRateLimitMiddleware: express.RequestHandler = (req, res, next) => {
  const sessionUserId = String((req as { pgSession?: { userId?: string } }).pgSession?.userId || "").trim();
  const actorKey = sessionUserId
    ? `ai_u::${sessionUserId}`
    : `ai_ip::${resolveTrustedClientIp(req)}`;
  if (!consumeFixedWindowRateLimit(aiEndpointRateTracker, actorKey, AI_RATE_LIMIT_MAX, AI_RATE_LIMIT_WINDOW_MS)) {
    return res.status(429).json({
      success: false,
      error: "Bạn đang gửi yêu cầu AI quá nhanh. Vui lòng chờ giây lát rồi thử lại.",
    });
  }
  next();
};
app.use("/api/ai/", requireAppAuth, aiRateLimitMiddleware);

registerPostgresSyncRoutes(app);
registerScheduledAlertRoutes(app);
registerAttendanceRoutes(app);
registerWeeklyRosterRoutes(app);
registerReportSheetProxyRoutes(app);
registerLeaveSheetRoutes(app);

// Health Check API (also wakes scheduled-alert catch-up at most once every 15s)
let lastHealthWakeTickAt = 0;
app.get("/api/health", (req, res) => {
  telegramManager.updateHostLabel(getRequestHostLabel(req));
  const nowMs = Date.now();
  if (nowMs - lastHealthWakeTickAt >= 15000) {
    lastHealthWakeTickAt = nowMs;
    triggerScheduledAlertsCatchUp();
    triggerLeaveSheetAutoSyncCatchUp("health_ping");
    triggerDbIncrementalSyncCatchUp("health_ping");
  }
  res.json({
    status: "ok",
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
    telegram: telegramManager.getStatus(),
    timestamp: new Date().toISOString(),
  });
});

// ==========================================
// LIVE DATA CONTEXT SYNC & TELEGRAM BOT Q&A
// ==========================================
app.post("/api/assistant/sync-context", requireAppAuth, async (req, res) => {
  try {
    telegramManager.updateHostLabel(getRequestHostLabel(req));
    const { liveContext, telegramConfig } = req.body || {};
    const [callerIsAdmin, canSyncGlobal] = await Promise.all([
      isSessionSystemAdmin(req),
      canSessionUpdateGlobalContext(req),
    ]);
    let syncedGlobalContext = false;
    if (canSyncGlobal && liveContext && typeof liveContext === "object") {
      telegramManager.updateLiveContext(liveContext);
      syncedGlobalContext = true;
      if (liveContext.settings && typeof liveContext.settings === "object") {
        void mergeSheetConfigIntoSettingsDbIfMissing(liveContext.settings);
      }
    }

    if (callerIsAdmin && telegramConfig && typeof telegramConfig === "object") {
      const existingDelivery = telegramManager.getDeliveryConfig();
      const incomingToken = String(telegramConfig.botToken || "").trim();
      const effectiveToken =
        incomingToken.length > 10 ? incomingToken : existingDelivery.botToken || "";
      const effectiveChatId =
        String(telegramConfig.defaultChatId || "").trim() ||
        existingDelivery.defaultChatId ||
        "";
      if (effectiveToken) {
        telegramManager.configure({
          botToken: effectiveToken,
          defaultChatId: effectiveChatId,
          enabled:
            telegramConfig.enabled !== undefined
              ? Boolean(telegramConfig.enabled)
              : existingDelivery.enabled,
        });
      }
    }

    triggerScheduledAlertsCatchUp();
    const syncActor = await resolveAuthenticatedActorForHttp(req, liveContext || telegramManager.getLiveContext());
    const userMemories = syncActor.userId
      ? await listUserMemories(syncActor.userId, { includeDepartmentRules: true }).catch(() => [])
      : [];
    res.json({
      success: true,
      syncedGlobalContext,
      telegram: telegramManager.getStatus(),
      telegramLearnedMemories: userMemories.map((m) => ({
        id: m.id,
        category: m.category,
        content: m.content,
        source: m.source,
        createdAt: m.createdAt,
      })),
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: sanitizePublicServerError(error, "Failed to sync context"),
    });
  }
});

app.get("/api/telegram/status", requireAppAuth, (req, res) => {
  telegramManager.updateHostLabel(getRequestHostLabel(req));
  res.json({
    success: true,
    data: telegramManager.getStatus(),
  });
});

app.post("/api/telegram/config", requireAdminAuth, async (req, res) => {
  try {
    telegramManager.updateHostLabel(getRequestHostLabel(req));
    const session = (req as any).pgSession;
    const { botToken, clearToken, defaultChatId, enabled, liveContext } = req.body || {};
    if (liveContext && typeof liveContext === "object") {
      telegramManager.updateLiveContext(liveContext);
    }

    const saved = await saveTelegramConfigToDb({
      botToken: typeof botToken === "string" ? botToken : undefined,
      clearToken: Boolean(clearToken),
      defaultChatId: typeof defaultChatId === "string" ? defaultChatId : undefined,
      qaEnabled: enabled !== false,
      actorId: session?.userId || "USR-ADMIN",
      actorName: session?.name || "Admin",
    });

    telegramManager.configure({
      botToken: saved.effectiveToken,
      defaultChatId: saved.defaultChatId,
      enabled: saved.enabled,
    });

    res.json({
      success: true,
      hasBotToken: Boolean(saved.effectiveToken),
      tokenHint: saved.effectiveToken.length >= 8 ? `••••${saved.effectiveToken.slice(-6)}` : "",
      updatedAtMs: saved.updatedAtMs,
      status: telegramManager.getStatus(),
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: sanitizePublicServerError(error, "Không thể lưu cấu hình Telegram Bot"),
    });
  }
});

app.post("/api/telegram/test", requireAdminAuth, async (req, res) => {
  try {
    telegramManager.updateHostLabel(getRequestHostLabel(req));
    const session = (req as any).pgSession;
    const { botToken, defaultChatId, liveContext, enabled } = req.body || {};
    if (liveContext) {
      telegramManager.updateLiveContext(liveContext);
    }
    const cleanIncoming = typeof botToken === "string" ? botToken.trim() : "";
    const effectiveToken =
      cleanIncoming.length > 10 ? cleanIncoming : telegramManager.getDeliveryConfig().botToken || "";
    const result = await telegramManager.testConnection(effectiveToken, defaultChatId);
    if (effectiveToken) {
      await saveTelegramConfigToDb({
        botToken: effectiveToken,
        defaultChatId: String(defaultChatId || ""),
        qaEnabled: enabled !== false,
        actorId: session?.userId || "USR-ADMIN",
        actorName: session?.name || "Admin",
      }).catch(() => {});
      telegramManager.configure(
        {
          botToken: effectiveToken,
          defaultChatId: String(defaultChatId || ""),
          enabled: enabled !== false,
        },
        true
      );
      await telegramManager.waitForPollSettled(3200);
    }
    res.json({
      success: true,
      data: result,
      status: telegramManager.getStatus(),
    });
  } catch (error: any) {
    res.status(400).json({
      success: false,
      error: sanitizeTelegramErrorMessage(error, "Không thể kết nối Telegram Bot"),
      status: telegramManager.getStatus(),
    });
  }
});

app.post("/api/telegram/pause", requireAdminAuth, async (req, res) => {
  try {
    telegramManager.updateHostLabel(getRequestHostLabel(req));
    const status = await telegramManager.pausePolling();
    res.json({
      success: true,
      data: status,
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: sanitizePublicServerError(error, "Không thể tạm dừng lắng nghe Telegram"),
    });
  }
});

app.post("/api/telegram/retry", requireAdminAuth, async (req, res) => {
  try {
    telegramManager.updateHostLabel(getRequestHostLabel(req));
    const { botToken, defaultChatId, liveContext } = req.body || {};
    if (liveContext) {
      telegramManager.updateLiveContext(liveContext);
    }
    if (typeof botToken === "string" && botToken.trim().length > 10) {
      telegramManager.configure(
        {
          botToken: botToken.trim(),
          defaultChatId: String(defaultChatId || ""),
          enabled: true,
        },
        true
      );
      await telegramManager.waitForPollSettled(3200);
    } else {
      await telegramManager.retryPolling(true);
    }
    res.json({
      success: true,
      data: telegramManager.getStatus(),
    });
  } catch (error: any) {
    res.status(400).json({
      success: false,
      error: sanitizeTelegramErrorMessage(error, "Không thể kết nối lại Telegram Bot"),
      data: telegramManager.getStatus(),
    });
  }
});

app.post("/api/telegram/verify-exclusivity", requireAdminAuth, async (req, res) => {
  try {
    telegramManager.updateHostLabel(getRequestHostLabel(req));
    const { botToken } = req.body || {};
    const report = await telegramManager.verifyBotExclusivity(botToken);
    res.json({
      success: true,
      data: report,
      status: telegramManager.getStatus(),
    });
  } catch (error: any) {
    res.status(400).json({
      success: false,
      error: sanitizeTelegramErrorMessage(error, "Không thể kiểm tra độc quyền Telegram Bot"),
      status: telegramManager.getStatus(),
    });
  }
});

app.post("/api/telegram/detect-chats", requireAdminAuth, async (req, res) => {
  try {
    const { botToken } = req.body || {};
    const chats = await telegramManager.detectRecentChats(botToken);
    res.json({
      success: true,
      data: chats,
    });
  } catch (error: any) {
    res.status(400).json({
      success: false,
      error: sanitizeTelegramErrorMessage(error, "Không thể dò Chat ID từ Telegram"),
    });
  }
});

app.post("/api/telegram/send-test-message", requireAdminAuth, async (req, res) => {
  try {
    telegramManager.updateHostLabel(getRequestHostLabel(req));
    const { botToken, defaultChatId, customMessage } = req.body || {};
    const cleanToken = typeof botToken === "string" && botToken.trim().length > 10
      ? botToken.trim()
      : telegramManager.getDeliveryConfig().botToken || "";
    const targetChatId =
      String(defaultChatId || "").trim() ||
      telegramManager.getDeliveryConfig().defaultChatId ||
      "";
    if (!cleanToken) {
      return res.status(400).json({
        success: false,
        error: "Chưa có Telegram Bot Token trên máy chủ để gửi tin nhắn thử.",
      });
    }
    if (!targetChatId) {
      return res.status(400).json({
        success: false,
        error: "Vui lòng nhập Chat ID đích trước khi gửi tin nhắn thử.",
      });
    }
    const nowVN = new Intl.DateTimeFormat("vi-VN", {
      timeZone: "Asia/Ho_Chi_Minh",
      dateStyle: "short",
      timeStyle: "medium",
      hour12: false,
    }).format(new Date());
    const text =
      typeof customMessage === "string" && customMessage.trim()
        ? customMessage.trim().slice(0, 3500)
        : `🔔 **KIỂM TRA KẾT NỐI TELEGRAM THÀNH CÔNG**\n🏥 Hệ thống Bệnh viện ĐK Sông Thương · Khoa Cận Lâm Sàng\n🕒 Thời điểm kiểm tra: **${nowVN}** (Asia/Ho_Chi_Minh)\n✅ Kênh nhận thông báo tự động (${targetChatId}) đã hoạt động ổn định.`;
    const sendRes = await telegramManager.sendMessage(targetChatId, text, cleanToken);
    res.json({
      success: true,
      messageCount: sendRes.messageCount,
      targetChatId,
      status: telegramManager.getStatus(),
    });
  } catch (error: any) {
    res.status(400).json({
      success: false,
      error: sanitizeTelegramErrorMessage(error, "Không thể gửi tin nhắn thử qua Telegram"),
      status: telegramManager.getStatus(),
    });
  }
});

app.post("/api/telegram/webhook", async (req, res) => {
  try {
    const webhookAuth = verifyTelegramWebhookRequest({
      configuredSecret: process.env.TELEGRAM_WEBHOOK_SECRET,
      providedHeader: String(req.headers["x-telegram-bot-api-secret-token"] || ""),
    });
    if (!webhookAuth.valid && "status" in webhookAuth) {
      return res.status(webhookAuth.status).json({ ok: false, error: webhookAuth.error });
    }

    const body = req.body;
    const isValidUpdate =
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      (typeof body.update_id === "number" ||
        Boolean(
          body.message || body.edited_message || body.channel_post || body.callback_query
        ));
    if (!isValidUpdate) {
      return res.status(400).json({ ok: false, error: "Invalid Telegram update payload" });
    }

    if (!telegramManager.getStatus().configured) {
      return res.status(200).json({ ok: true, ignored: "bot_not_configured" });
    }

    await telegramManager.handleIncomingUpdate(body);
    res.json({ ok: true });
  } catch (error: any) {
    console.error("[TelegramWebhook] Update handling warning:", sanitizeTelegramErrorMessage(error, "Unknown error"));
    res.status(200).json({ ok: true });
  }
});

// ==========================================
// TELEGRAM 2-STEP OTP PAIRING ROUTES
// ==========================================
async function resolveAuthenticatedActorForHttp(req: express.Request, _effectiveContext?: any) {
  const session = (req as { pgSession?: { userId?: string; name?: string; role?: string } }).pgSession;
  let userId = session?.userId ? String(session.userId).trim() : undefined;
  let userName = session?.name ? String(session.name).trim() : undefined;
  let linkedStaffUserId: string | undefined;

  if (isPostgresConfigured()) {
    const pgActor = await resolvePgRequestActor(req);
    if (!pgActor || !pgActor.actorAccess?.userId || pgActor.matchedDbUser?.status === "Inactive") {
      return {
        userId: "",
        userName: "",
        linkedStaffUserId: undefined,
        pgActor: null,
      };
    }
    userId = pgActor.actorAccess.userId;
    userName = pgActor.actorAccess.userName || pgActor.session?.name || userName;
    const dbLinked = (pgActor.matchedDbUser as { linkedStaffUserId?: string } | undefined)?.linkedStaffUserId;
    if (typeof dbLinked === "string" && dbLinked.trim()) {
      linkedStaffUserId = dbLinked.trim();
    }
    return {
      userId,
      userName: userName || "Cán bộ Khoa CLS",
      linkedStaffUserId,
      pgActor,
    };
  }

  // Local dev preview only (no PostgreSQL configured)
  const serverCtx = telegramManager.getLiveContext();
  if (!userId) {
    const hdrUid = String(req.headers["x-cls-user-id"] || "").trim();
    if (hdrUid) userId = hdrUid;
  }
  if (!userId && serverCtx?.currentUser?.id) {
    userId = String(serverCtx.currentUser.id).trim();
  }
  if (!userName && serverCtx?.currentUser?.name) {
    userName = String(serverCtx.currentUser.name).trim();
  }
  if (!linkedStaffUserId && Array.isArray(serverCtx?.users) && userId) {
    const ctxMatched = serverCtx.users.find((u: any) => u?.id === userId);
    if (ctxMatched?.linkedStaffUserId) {
      linkedStaffUserId = String(ctxMatched.linkedStaffUserId).trim();
    }
  }

  return {
    userId: userId || "",
    userName: userName || "Cán bộ Khoa CLS",
    linkedStaffUserId,
    pgActor: null,
  };
}

async function resolveAuthoritativeAiScope(req: express.Request, candidateContext: any) {
  const serverCtx = telegramManager.getLiveContext();
  if (isPostgresConfigured()) {
    const pgActor = await resolvePgRequestActor(req);
    if (!pgActor || !pgActor.actorAccess?.userId || pgActor.matchedDbUser?.status === "Inactive") {
      return {
        ok: false as const,
        status: 403,
        error: "Không xác thực được quyền truy cập tài khoản từ cơ sở dữ liệu.",
      };
    }
    const linkedStaffId =
      typeof (pgActor.matchedDbUser as { linkedStaffUserId?: string } | undefined)?.linkedStaffUserId === "string"
        ? String((pgActor.matchedDbUser as { linkedStaffUserId?: string }).linkedStaffUserId).trim() || undefined
        : undefined;
    const scope = buildAiActorScopeFromInputs({
      channel: "web",
      userId: pgActor.actorAccess.userId,
      userName: pgActor.actorAccess.userName || pgActor.session?.name || "Cán bộ Khoa CLS",
      linkedStaffUserId: linkedStaffId,
      isVerifiedTelegram: true,
      users: pgActor.users,
      staffProfiles: pgActor.staffProfiles,
      departments: pgActor.departments,
      rooms: pgActor.rooms,
    });
    const rbacSafeContext =
      candidateContext && typeof candidateContext === "object"
        ? {
            ...candidateContext,
            users: pgActor.users,
            staffProfiles: pgActor.staffProfiles,
            departments: pgActor.departments,
            rooms: pgActor.rooms,
          }
        : {
            users: pgActor.users,
            staffProfiles: pgActor.staffProfiles,
            departments: pgActor.departments,
            rooms: pgActor.rooms,
          };
    return {
      ok: true as const,
      actor: {
        userId: pgActor.actorAccess.userId,
        userName: pgActor.actorAccess.userName || pgActor.session?.name || "Cán bộ Khoa CLS",
        linkedStaffUserId: linkedStaffId,
      },
      scope,
      users: pgActor.users,
      staffProfiles: pgActor.staffProfiles,
      departments: pgActor.departments,
      rooms: pgActor.rooms,
      rbacSafeContext,
    };
  }

  // Local dev preview without PostgreSQL: derive RBAC arrays only from server memory, never req.body.liveContext
  const actor = await resolveAuthenticatedActorForHttp(req, serverCtx);
  const authArrays = extractArraysFromLiveContext(serverCtx);
  const scope = buildAiActorScopeFromInputs({
    channel: "web",
    userId: actor.userId || undefined,
    userName: actor.userName,
    linkedStaffUserId: actor.linkedStaffUserId,
    isVerifiedTelegram: true,
    users: authArrays.users,
    staffProfiles: authArrays.staffProfiles,
    departments: authArrays.departments,
    rooms: authArrays.rooms,
  });
  return {
    ok: true as const,
    actor: {
      userId: actor.userId,
      userName: actor.userName,
      linkedStaffUserId: actor.linkedStaffUserId,
    },
    scope,
    users: authArrays.users,
    staffProfiles: authArrays.staffProfiles,
    departments: authArrays.departments,
    rooms: authArrays.rooms,
    rbacSafeContext: candidateContext || serverCtx || {},
  };
}

app.post("/api/telegram/pairing-code", requireAppAuth, async (req, res) => {
  try {
    telegramManager.updateHostLabel(getRequestHostLabel(req));
    const actor = await resolveAuthenticatedActorForHttp(req, telegramManager.getLiveContext());
    if (!actor.userId) {
      return res.status(401).json({
        success: false,
        error: "Không xác định được tài khoản đang đăng nhập để tạo mã OTP.",
      });
    }
    const created = await telegramManager.createPairingCodeForUser({
      userId: actor.userId,
      userName: actor.userName,
      linkedStaffUserId: actor.linkedStaffUserId,
    });
    res.json({
      success: true,
      data: {
        ...created,
        userId: actor.userId,
        userName: actor.userName,
        linkedStaffUserId: actor.linkedStaffUserId,
      },
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: sanitizePublicServerError(error, "Không thể tạo mã xác thực Telegram OTP"),
    });
  }
});

app.get("/api/telegram/pairing-status", requireAppAuth, async (req, res) => {
  try {
    const actor = await resolveAuthenticatedActorForHttp(req, telegramManager.getLiveContext());
    const isAdmin = await isSessionSystemAdmin(req);
    const [pairings, activeCode] = await Promise.all([
      telegramManager.listPairingsForUser(actor.userId, isAdmin),
      actor.userId ? telegramManager.getActivePairingCodeForUser(actor.userId) : Promise.resolve(null),
    ]);
    res.json({
      success: true,
      data: {
        userId: actor.userId,
        userName: actor.userName,
        linkedStaffUserId: actor.linkedStaffUserId,
        isAdmin,
        activeCode,
        pairings,
      },
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: sanitizePublicServerError(error, "Không thể tải danh sách liên kết Telegram"),
    });
  }
});

app.delete("/api/telegram/pairing/:senderId", requireAppAuth, async (req, res) => {
  try {
    const senderId = String(req.params.senderId || "").trim();
    if (!senderId || !/^-?\d{3,32}$/.test(senderId)) {
      return res.status(400).json({
        success: false,
        error: "Telegram Sender ID không hợp lệ.",
      });
    }
    const actor = await resolveAuthenticatedActorForHttp(req, telegramManager.getLiveContext());
    const isAdmin = await isSessionSystemAdmin(req);
    const revokeRes = await telegramManager.revokePairing(senderId, actor.userId, isAdmin);
    if (!revokeRes.ok) {
      return res.status(revokeRes.status || 400).json({
        success: false,
        error: revokeRes.error || "Không thể hủy liên kết Telegram",
      });
    }
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: sanitizePublicServerError(error, "Không thể hủy liên kết Telegram"),
    });
  }
});

// ==========================================
// SMART HOSPITAL VIRTUAL ASSISTANT (CHAT)
// ==========================================
app.post("/api/ai/assistant-chat", requireAppAuth, async (req, res) => {
  try {
    const { question, history, liveContext, learnedMemories, useWebSearch } = req.body || {};
    if (!question || !String(question).trim()) {
      return res.status(400).json({ success: false, error: "Vui lòng nhập câu hỏi." });
    }
    const cleanQuestion = String(question).trim();
    if (cleanQuestion.length > 4000) {
      return res.status(400).json({
        success: false,
        error: "Nội dung câu hỏi vượt quá giới hạn cho phép (tối đa 4.000 ký tự).",
      });
    }
    const effectiveContext = liveContext || telegramManager.getLiveContext();
    if (liveContext && (await canSessionUpdateGlobalContext(req))) {
      telegramManager.updateLiveContext(liveContext);
    }

    const authScope = await resolveAuthoritativeAiScope(req, effectiveContext);
    if (!authScope.ok) {
      return res.status(authScope.status).json({ success: false, error: authScope.error });
    }
    const { actor, rbacSafeContext } = authScope;
    const userPreferences = actor.userId
      ? await getUserAiPreferences(actor.userId).catch(() => undefined)
      : undefined;

    const result = await askHospitalAssistant({
      question: cleanQuestion,
      history: Array.isArray(history) ? history.slice(-20) : [],
      liveContext: rbacSafeContext,
      learnedMemories: Array.isArray(learnedMemories) ? learnedMemories : undefined,
      useWebSearch: typeof useWebSearch === "boolean" ? useWebSearch : undefined,
      userName: actor.userName,
      channel: "web",
      actorContext: {
        userId: actor.userId || undefined,
        userName: actor.userName,
        linkedStaffUserId: actor.linkedStaffUserId,
        userPreferences,
      },
    });

    res.json({
      success: true,
      data: result,
      source: result.modelUsed,
    });
  } catch (error: any) {
    console.error("Error in /api/ai/assistant-chat:", error);
    res.status(500).json({
      success: false,
      error: sanitizePublicServerError(error, "Lỗi xử lý Trợ lý Ảo AI"),
    });
  }
});

// ==========================================
// USER-ISOLATED AI MEMORY, PREFERENCES, FEEDBACK & PROACTIVE INSIGHTS
// ==========================================
app.get("/api/ai/memories", requireAppAuth, async (req, res) => {
  try {
    const actor = await resolveAuthenticatedActorForHttp(req, telegramManager.getLiveContext());
    if (!actor.userId) {
      return res.status(401).json({ success: false, error: "Cần đăng nhập để truy cập bộ nhớ cá nhân." });
    }
    const memories = await listUserMemories(actor.userId, { includeDepartmentRules: true });
    res.json({ success: true, data: memories });
  } catch (error: any) {
    res.status(500).json({ success: false, error: sanitizePublicServerError(error, "Không thể tải ghi nhớ") });
  }
});

app.post("/api/ai/memories", requireAppAuth, async (req, res) => {
  try {
    const actor = await resolveAuthenticatedActorForHttp(req, telegramManager.getLiveContext());
    if (!actor.userId) {
      return res.status(401).json({ success: false, error: "Cần đăng nhập để lưu ghi nhớ." });
    }
    const isAdmin = await isSessionSystemAdmin(req);
    const { content, category, scope } = req.body || {};
    const addRes = await addUserMemory({
      userId: actor.userId,
      content: String(content || ""),
      category: category || "fact",
      source: "user",
      scope: scope === "department_rule" && isAdmin ? "department_rule" : "personal",
      canWriteDepartmentRule: isAdmin,
      verifiedStatus: "unverified_note",
    });
    if (!addRes.ok) {
      return res.status(400).json({ success: false, error: addRes.error });
    }
    res.json({ success: true, data: addRes.memory });
  } catch (error: any) {
    res.status(500).json({ success: false, error: sanitizePublicServerError(error, "Không thể lưu ghi nhớ") });
  }
});

app.put("/api/ai/memories/:id", requireAppAuth, async (req, res) => {
  try {
    const actor = await resolveAuthenticatedActorForHttp(req, telegramManager.getLiveContext());
    if (!actor.userId) {
      return res.status(401).json({ success: false, error: "Cần đăng nhập để cập nhật ghi nhớ." });
    }
    const isAdmin = await isSessionSystemAdmin(req);
    const { content, category } = req.body || {};
    const updRes = await updateUserMemory({
      userId: actor.userId,
      memoryId: String(req.params.id || ""),
      content: String(content || ""),
      category,
      isAdmin,
    });
    if (!updRes.ok) {
      return res.status(403).json({ success: false, error: updRes.error });
    }
    res.json({ success: true, data: updRes.memory });
  } catch (error: any) {
    res.status(500).json({ success: false, error: sanitizePublicServerError(error, "Không thể cập nhật ghi nhớ") });
  }
});

app.delete("/api/ai/memories/:id", requireAppAuth, async (req, res) => {
  try {
    const actor = await resolveAuthenticatedActorForHttp(req, telegramManager.getLiveContext());
    if (!actor.userId) {
      return res.status(401).json({ success: false, error: "Cần đăng nhập để xóa ghi nhớ." });
    }
    const isAdmin = await isSessionSystemAdmin(req);
    const delRes = await deleteUserMemory({
      userId: actor.userId,
      memoryId: String(req.params.id || ""),
      isAdmin,
    });
    if (!delRes.ok) {
      return res.status(403).json({ success: false, error: delRes.error });
    }
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ success: false, error: sanitizePublicServerError(error, "Không thể xóa ghi nhớ") });
  }
});

app.get("/api/ai/preferences", requireAppAuth, async (req, res) => {
  try {
    const actor = await resolveAuthenticatedActorForHttp(req, telegramManager.getLiveContext());
    if (!actor.userId) {
      return res.status(401).json({ success: false, error: "Cần đăng nhập để đọc cấu hình cá nhân hóa." });
    }
    const prefs = await getUserAiPreferences(actor.userId);
    res.json({ success: true, data: prefs });
  } catch (error: any) {
    res.status(500).json({ success: false, error: sanitizePublicServerError(error, "Không thể tải tùy chọn AI") });
  }
});

app.put("/api/ai/preferences", requireAppAuth, async (req, res) => {
  try {
    const actor = await resolveAuthenticatedActorForHttp(req, telegramManager.getLiveContext());
    if (!actor.userId) {
      return res.status(401).json({ success: false, error: "Cần đăng nhập để lưu tùy chọn cá nhân hóa." });
    }
    const saved = await saveUserAiPreferences(actor.userId, req.body || {});
    res.json({ success: true, data: saved });
  } catch (error: any) {
    res.status(500).json({ success: false, error: sanitizePublicServerError(error, "Không thể lưu tùy chọn AI") });
  }
});

app.get("/api/ai/feedback", requireAppAuth, async (req, res) => {
  try {
    const actor = await resolveAuthenticatedActorForHttp(req, telegramManager.getLiveContext());
    if (!actor.userId) {
      return res.status(401).json({ success: false, error: "Cần đăng nhập để xem thống kê phản hồi." });
    }
    const isAdmin = await isSessionSystemAdmin(req);
    const analytics = await listFeedbackAnalytics({ userId: actor.userId, isAdmin });
    res.json({ success: true, data: analytics });
  } catch (error: any) {
    res.status(500).json({ success: false, error: sanitizePublicServerError(error, "Không thể tải thống kê phản hồi") });
  }
});

app.post("/api/ai/feedback", requireAppAuth, async (req, res) => {
  try {
    const { messageId, question, answerExcerpt, rating, comment, correctionText, liveContext } = req.body || {};
    const effectiveContext = liveContext || telegramManager.getLiveContext();
    const authScope = await resolveAuthoritativeAiScope(req, effectiveContext);
    if (!authScope.ok) {
      return res.status(authScope.status).json({ success: false, error: authScope.error });
    }
    const { actor, scope, rbacSafeContext } = authScope;
    if (!actor.userId) {
      return res.status(401).json({ success: false, error: "Cần đăng nhập để gửi phản hồi." });
    }
    const validRatings: AiFeedbackRating[] = ["accurate", "incomplete", "inaccurate", "irrelevant"];
    if (!validRatings.includes(rating)) {
      return res.status(400).json({ success: false, error: "Mức đánh giá không hợp lệ." });
    }
    const filteredContext = rbacSafeContext ? filterLiveContextByScope(rbacSafeContext, scope) : null;
    const saved = await recordAiFeedback({
      userId: actor.userId,
      userName: actor.userName,
      messageId: String(messageId || ""),
      question: question ? String(question) : undefined,
      answerExcerpt: answerExcerpt ? String(answerExcerpt) : undefined,
      rating,
      comment: comment ? String(comment) : undefined,
      correctionText: correctionText ? String(correctionText) : undefined,
      filteredContext,
    });
    res.json({ success: true, data: saved });
  } catch (error: any) {
    res.status(500).json({ success: false, error: sanitizePublicServerError(error, "Không thể lưu phản hồi AI") });
  }
});

const handleProactiveInsights = async (req: express.Request, res: express.Response) => {
  try {
    const bodyCtx = req.method === "POST" ? req.body?.liveContext : undefined;
    const effectiveContext = bodyCtx || telegramManager.getLiveContext();
    const authScope = await resolveAuthoritativeAiScope(req, effectiveContext);
    if (!authScope.ok) {
      return res.status(authScope.status).json({ success: false, error: authScope.error });
    }
    const { actor, scope, rbacSafeContext } = authScope;
    if (!actor.userId) {
      return res.status(401).json({ success: false, error: "Cần đăng nhập để nhận cảnh báo chủ động." });
    }
    const prefs = await getUserAiPreferences(actor.userId).catch(() => null);
    if (prefs && prefs.proactiveAlertsEnabled === false) {
      return res.json({
        success: true,
        data: { generatedAtIso: new Date().toISOString(), generatedAtVN: "", scopeLabel: "", insights: [], disabledByUser: true },
      });
    }
    const filteredContext = rbacSafeContext ? filterLiveContextByScope(rbacSafeContext, scope) : {};
    const out = buildProactiveOperationalInsights({ filteredContext, scope, maxItems: 6 });
    res.json({ success: true, data: out });
  } catch (error: any) {
    res.status(500).json({ success: false, error: sanitizePublicServerError(error, "Không thể tạo cảnh báo chủ động") });
  }
};
app.get("/api/ai/proactive-insights", requireAppAuth, handleProactiveInsights);
app.post("/api/ai/proactive-insights", requireAppAuth, handleProactiveInsights);

app.post("/api/ai/action-confirm", requireAppAuth, async (req, res) => {
  try {
    const { draftType, payload, liveContext } = req.body || {};
    const effectiveContext = liveContext || telegramManager.getLiveContext();
    const authScope = await resolveAuthoritativeAiScope(req, effectiveContext);
    if (!authScope.ok) {
      return res.status(authScope.status).json({ success: false, error: authScope.error });
    }
    const { actor, scope } = authScope;
    if (!actor.userId) {
      return res.status(401).json({ success: false, error: "Cần đăng nhập để xác nhận thao tác." });
    }

    if (draftType === "create_announcement") {
      if (!scope.isDepartmentWide && scope.tier === "staff") {
        return res.status(403).json({
          success: false,
          error: "Chỉ Quản trị viên hoặc cấp Quản lý mới có quyền phát hành thông báo khoa.",
        });
      }
      const title = String(payload?.title || "").trim().slice(0, 180);
      const content = String(payload?.content || "").trim().slice(0, 1200);
      if (!title || !content) {
        return res.status(400).json({ success: false, error: "Thiếu tiêu đề hoặc nội dung thông báo." });
      }
      return res.json({
        success: true,
        data: {
          approved: true,
          draftType: "create_announcement",
          sanitizedPayload: {
            title,
            content,
            category: String(payload?.category || "Thông báo chung").trim().slice(0, 60),
            isUrgent: Boolean(payload?.isUrgent),
            senderName: actor.userName,
          },
        },
      });
    }

    if (draftType === "create_task") {
      const title = String(payload?.title || "").trim().slice(0, 180);
      const dueDate = String(payload?.dueDate || "").trim().slice(0, 10);
      if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
        return res.status(400).json({ success: false, error: "Thiếu tiêu đề hoặc ngày hạn hợp lệ (YYYY-MM-DD)." });
      }
      return res.json({
        success: true,
        data: {
          approved: true,
          draftType: "create_task",
          sanitizedPayload: {
            title,
            description: String(payload?.description || "").trim().slice(0, 800),
            dueDate,
            assignee: String(payload?.assignee || actor.userName).trim().slice(0, 120),
            assigneeId: String(payload?.assigneeId || actor.linkedStaffUserId || actor.userId).trim().slice(0, 60),
            priority: ["Thấp", "Trung bình", "Cao", "Khẩn cấp"].includes(String(payload?.priority))
              ? String(payload.priority)
              : "Trung bình",
            taskType: [
              "Xét nghiệm khẩn",
              "Chẩn đoán hình ảnh",
              "Bảo trì thiết bị",
              "Kiểm chuẩn ISO",
              "Hội chẩn",
              "Đào tạo",
              "Hành chính",
              "Khác",
            ].includes(String(payload?.taskType))
              ? String(payload.taskType)
              : "Hành chính",
            level: String(payload?.level || "Khoa Cận Lâm Sàng").trim().slice(0, 100),
            advanceNoticeDays: Math.max(0, Math.min(30, Number(payload?.advanceNoticeDays ?? 1))),
          },
        },
      });
    }

    return res.status(400).json({ success: false, error: "Loại hành động không được hỗ trợ." });
  } catch (error: any) {
    res.status(500).json({ success: false, error: sanitizePublicServerError(error, "Không thể xác nhận thao tác") });
  }
});

// ==========================================
// PILLAR 1: AI MORNING BRIEFING GENERATOR
// ==========================================
app.post("/api/ai/morning-briefing", requireAppAuth, async (req, res) => {
  try {
    const { reportDate, yesterdayStats, liveContext } = req.body || {};
    const effectiveContext = liveContext || telegramManager.getLiveContext();
    if (liveContext && (await canSessionUpdateGlobalContext(req))) {
      telegramManager.updateLiveContext(liveContext);
    }
    const authScope = await resolveAuthoritativeAiScope(req, effectiveContext);
    if (!authScope.ok) {
      return res.status(authScope.status).json({ success: false, error: authScope.error });
    }
    const { actor, rbacSafeContext } = authScope;

    const result = await generateLiveMorningBriefing({
      reportDate: reportDate || new Date().toISOString().split("T")[0],
      liveContext: rbacSafeContext,
      fallbackStats: yesterdayStats,
      actorContext: {
        userId: actor.userId || undefined,
        userName: actor.userName,
        linkedStaffUserId: actor.linkedStaffUserId,
      },
    });

    return res.json({
      success: true,
      source: result.source,
      data: result.data,
    });
  } catch (error: any) {
    console.error("Error in /api/ai/morning-briefing:", error);
    res.status(500).json({ success: false, error: sanitizePublicServerError(error, "Internal AI Error") });
  }
});

// ==========================================
// AI DETAILED MEETING MINUTES SYNTHESIS
// ==========================================
app.post("/api/ai/meeting-detailed-minutes", requireAppAuth, async (req, res) => {
  try {
    const authScope = await resolveAuthoritativeAiScope(req, telegramManager.getLiveContext());
    if (!authScope.ok) {
      return res.status(authScope.status).json({ success: false, error: authScope.error });
    }
    const { meeting, clientStats } = req.body || {};
    if (!meeting || !meeting.title) {
      return res.status(400).json({
        success: false,
        error: "Thiếu thông tin cuộc họp để tạo biên bản chi tiết.",
      });
    }

    const result = await generateDetailedMeetingMinutes({
      meeting,
      clientStats: clientStats || null,
    });

    return res.json({
      success: true,
      source: result.modelUsed,
      data: result.report,
    });
  } catch (error: any) {
    console.error("Error in /api/ai/meeting-detailed-minutes:", error);
    const msg = sanitizePublicServerError(error, "Không thể tạo biên bản chi tiết cuộc họp bằng AI.");
    const status = msg.includes("429") ? 429 : msg.includes("GEMINI_API_KEY") ? 503 : 500;
    return res.status(status).json({
      success: false,
      error: msg,
    });
  }
});

// ==========================================
// PILLAR 2: PREDICTIVE WORKLOAD & ROSTERING
// ==========================================
app.post("/api/ai/workload-forecast", requireAppAuth, async (req, res) => {
  try {
    const { liveContext } = req.body || {};
    const rawContext = liveContext || telegramManager.getLiveContext();
    if (liveContext && (await canSessionUpdateGlobalContext(req))) {
      telegramManager.updateLiveContext(liveContext);
    }
    const authScope = await resolveAuthoritativeAiScope(req, rawContext);
    if (!authScope.ok) {
      return res.status(authScope.status).json({ success: false, error: authScope.error });
    }
    const effectiveContext = filterLiveContextByScope(authScope.rbacSafeContext, authScope.scope);

    const weekdayAvgs: Array<{ dayOfWeek: string; avgTotal: number; sampleDays: number }> =
      effectiveContext?.caseReports?.weekdayAverages || [];
    const latestDay = effectiveContext?.caseReports?.latestRecordedDay;

    // Derive baseline per day from actual Google Sheet history when available
    const validWeekdayAvgs = weekdayAvgs.filter((w) => w.avgTotal > 0);
    const baseAvg =
      validWeekdayAvgs.length > 0
        ? Math.round(validWeekdayAvgs.reduce((sum, w) => sum + w.avgTotal, 0) / validWeekdayAvgs.length)
        : latestDay?.totalCases || 0;

    // Compute real category ratios from active year's monthly data
    const monthlyTotals = effectiveContext?.caseReports?.monthlyTotals || [];
    let cdhaShare = 0.38;
    let xnShare = 0.52;
    let tdcnShare = 0.1;

    if (monthlyTotals.length > 0) {
      let sumTotal = 0;
      let sumCdha = 0;
      let sumXn = 0;
      let sumTdcn = 0;
      monthlyTotals.forEach((m: any) => {
        sumTotal += m.totalCases || 0;
        (m.byCategory || []).forEach((c: any) => {
          const catLower = String(c.category || "").toLowerCase();
          if (catLower.includes("xét nghiệm") || catLower.includes("huyết học") || catLower.includes("sinh hóa") || catLower.includes("vi sinh")) {
            sumXn += c.total || 0;
          } else if (catLower.includes("x quang") || catLower.includes("x-quang") || catLower.includes("clvt") || catLower.includes("ct") || catLower.includes("mri") || catLower.includes("siêu âm") || catLower.includes("cđha")) {
            sumCdha += c.total || 0;
          } else {
            sumTdcn += c.total || 0;
          }
        });
      });
      if (sumTotal > 0) {
        cdhaShare = sumCdha / sumTotal;
        xnShare = sumXn / sumTotal;
        tdcnShare = Math.max(0, 1 - cdhaShare - xnShare);
      }
    }

    const orderedWeekdays = ["Thứ Hai", "Thứ Ba", "Thứ Tư", "Thứ Năm", "Thứ Sáu", "Thứ Bảy", "Chủ Nhật"];
    const baseDate = new Date();
    const dailyForecasts = orderedWeekdays.map((dow, idx) => {
      const matched = weekdayAvgs.find((w) => w.dayOfWeek === dow);
      const isWeekend = dow === "Thứ Bảy" || dow === "Chủ Nhật";
      const predictedTotal =
        matched && matched.avgTotal > 0
          ? matched.avgTotal
          : baseAvg > 0
          ? Math.round(baseAvg * (isWeekend ? 0.6 : dow === "Thứ Hai" ? 1.15 : 1.0))
          : 0;
      const d = new Date(baseDate);
      d.setDate(baseDate.getDate() + idx + 1);
      const dateStr = d.toISOString().split("T")[0];
      const delta = Math.round(predictedTotal * 0.08);
      return {
        date: dateStr,
        dayOfWeek: dow,
        isWeekend,
        predictedTotal,
        lowerBound: Math.max(0, predictedTotal - delta),
        upperBound: predictedTotal + delta,
        cdhaPredicted: Math.round(predictedTotal * cdhaShare),
        xetNghiemPredicted: Math.round(predictedTotal * xnShare),
        thamDoCnPredicted: Math.max(
          0,
          predictedTotal - Math.round(predictedTotal * cdhaShare) - Math.round(predictedTotal * xnShare)
        ),
        surgeRiskFactor:
          predictedTotal > baseAvg * 1.1
            ? ("HIGH" as const)
            : predictedTotal > baseAvg * 0.8
            ? ("MEDIUM" as const)
            : ("LOW" as const),
        weatherOrEventContext:
          matched && matched.sampleDays > 0
            ? `Tính từ trung bình ${matched.sampleDays} ngày ${dow} thực tế đã ghi nhận`
            : baseAvg > 0
            ? "Ước tính từ dữ liệu lịch sử gần nhất"
            : "Chưa có dữ liệu Google Sheet đồng bộ",
      };
    });

    const totalPredictedWeek = dailyForecasts.reduce((s, d) => s + d.predictedTotal, 0);
    const peakItem = dailyForecasts.reduce(
      (best, cur) => (cur.predictedTotal > best.predictedTotal ? cur : best),
      dailyForecasts[0]
    );
    const activeStaffTotal = effectiveContext?.staff?.activeCount || effectiveContext?.staff?.totalCount || 12;
    const leaveTodayCount = Number(
      effectiveContext?.attendanceIntelligence?.onLeaveTodayCount ??
        effectiveContext?.attendanceIntelligence?.todayOnLeave?.length ??
        0
    );
    const leaveRequestsAll: any[] = Array.isArray(effectiveContext?.staff?.leaveRequests)
      ? effectiveContext.staff.leaveRequests
      : [];

    const buildHourlyRosteringForDay = (dayVolume: number, dateISO: string) => {
      const onLeaveThatDay = leaveRequestsAll.filter(
        (lr) =>
          lr?.status !== "Từ chối" &&
          lr?.startDate &&
          String(lr.startDate).slice(0, 10) <= dateISO &&
          String(lr.endDate || lr.startDate).slice(0, 10) >= dateISO
      ).length;
      const availableStaff = Math.max(4, activeStaffTotal - (onLeaveThatDay || leaveTodayCount));
      const volumeScale = baseAvg > 0 ? Math.max(0.45, Math.min(1.4, dayVolume / baseAvg)) : 1;
      const effectiveVol = dayVolume || baseAvg || 0;

      return [
        {
          timeSlot: "07:30 - 09:30",
          periodName: "Cao điểm sáng 1 - Lấy mẫu & Khám ngoại trú",
          expectedVolume: Math.round(effectiveVol * 0.36),
          recommendedDoctors: Math.max(1, Math.min(availableStaff, Math.round(availableStaff * 0.25 * volumeScale))),
          recommendedTechnicians: Math.max(2, Math.min(availableStaff, Math.round(availableStaff * 0.45 * volumeScale))),
          recommendedReceivers: dayVolume >= baseAvg * 0.9 ? 2 : 1,
          expectedTATMin: 30,
          standardTATMin: 45,
          keyDirectives: [
            onLeaveThatDay > 0
              ? `Lưu ý có ${onLeaveThatDay} nhân sự đăng ký nghỉ ngày này — ưu tiên bố trí khu vực tải cao`
              : "Ưu tiên giải tỏa khu vực có lưu lượng lớn nhất theo số liệu thực tế",
            "Bác sĩ duyệt kết quả song song trên LIS/PACS ngay khi KTV hoàn tất",
          ],
        },
        {
          timeSlot: "09:30 - 11:30",
          periodName: "Cao điểm sáng 2 - Chẩn đoán hình ảnh & Trả kết quả",
          expectedVolume: Math.round(effectiveVol * 0.3),
          recommendedDoctors: Math.max(1, Math.min(availableStaff, Math.round(availableStaff * 0.25 * volumeScale))),
          recommendedTechnicians: Math.max(2, Math.min(availableStaff, Math.round(availableStaff * 0.4 * volumeScale))),
          recommendedReceivers: dayVolume >= baseAvg * 0.9 ? 2 : 1,
          expectedTATMin: 35,
          standardTATMin: 50,
          keyDirectives: [
            "Tập trung trả kết quả đúng giờ hẹn khám ngoại trú buổi sáng",
            "Duy trì luồng ưu tiên STAT cho các ca cấp cứu",
          ],
        },
        {
          timeSlot: "13:30 - 16:30",
          periodName: "Ca chiều - Nội trú, Thủ thuật & Hội chẩn",
          expectedVolume: Math.round(effectiveVol * 0.24),
          recommendedDoctors: Math.max(1, Math.round(availableStaff * 0.18 * volumeScale)),
          recommendedTechnicians: Math.max(2, Math.round(availableStaff * 0.3 * volumeScale)),
          recommendedReceivers: 1,
          expectedTATMin: 28,
          standardTATMin: 40,
          keyDirectives: [
            "Thực hiện các kỹ thuật chuyên sâu, đối soát số liệu cuối ngày",
            "Bàn giao rõ danh sách máy móc/cảnh báo sang kíp trực",
          ],
        },
        {
          timeSlot: "16:30 - 07:30 (Hôm sau)",
          periodName: "Ca trực Cấp cứu & Nội trú 24/7",
          expectedVolume: Math.round(effectiveVol * 0.1),
          recommendedDoctors: 1,
          recommendedTechnicians: 2,
          recommendedReceivers: 1,
          expectedTATMin: 20,
          standardTATMin: 30,
          keyDirectives: [
            "Đảm bảo thiết bị cấp cứu (CT, X-quang, Sinh hóa/Huyết học) luôn sẵn sàng",
          ],
        },
      ];
    };

    const hourlyRosteringByDay: Record<string, ReturnType<typeof buildHourlyRosteringForDay>> = {};
    for (const df of dailyForecasts) {
      hourlyRosteringByDay[df.dayOfWeek] = buildHourlyRosteringForDay(df.predictedTotal, df.date);
    }

    const weekendTotals = dailyForecasts
      .filter((d) => d.isWeekend && d.predictedTotal > 0)
      .map((d) => d.predictedTotal);
    const weekendRangeText =
      weekendTotals.length > 0
        ? weekendTotals.length === 1 || Math.min(...weekendTotals) === Math.max(...weekendTotals)
          ? `~${weekendTotals[0].toLocaleString("vi-VN")} ca`
          : `${Math.min(...weekendTotals).toLocaleString("vi-VN")} - ${Math.max(...weekendTotals).toLocaleString("vi-VN")} ca`
        : "Chưa có dữ liệu cuối tuần";

    const measuredTatMinutes =
      typeof effectiveContext?.caseReports?.measuredTatMinutes === "number" &&
      Number.isFinite(effectiveContext.caseReports.measuredTatMinutes)
        ? effectiveContext.caseReports.measuredTatMinutes
        : null;

    const prevBaselineWeek = baseAvg > 0 ? baseAvg * 7 : 0;
    const weekOverWeekDeltaPct =
      prevBaselineWeek > 0 && totalPredictedWeek > 0
        ? Math.round(((totalPredictedWeek - prevBaselineWeek) / prevBaselineWeek) * 1000) / 10
        : null;

    const xnTotal = dailyForecasts.reduce((s, d) => s + d.xetNghiemPredicted, 0);
    const cdhaTotal = dailyForecasts.reduce((s, d) => s + d.cdhaPredicted, 0);
    const tdcnTotal = dailyForecasts.reduce((s, d) => s + d.thamDoCnPredicted, 0);
    const deptSum = xnTotal + cdhaTotal + tdcnTotal;
    const xnPct = deptSum > 0 ? Math.round((xnTotal / deptSum) * 100) : Math.round(xnShare * 100);
    const cdhaPct = deptSum > 0 ? Math.round((cdhaTotal / deptSum) * 100) : Math.round(cdhaShare * 100);
    const tdcnPct = Math.max(0, 100 - xnPct - cdhaPct);

    const fallbackData = {
      forecastRange: "7 ngày tiếp theo (Dựa trên số liệu thực tế)",
      totalPredictedWeek,
      peakDay:
        peakItem.predictedTotal > 0
          ? `${peakItem.dayOfWeek} (~${peakItem.predictedTotal.toLocaleString("vi-VN")} ca)`
          : "Chưa đủ dữ liệu",
      weekendRangeText,
      weekOverWeekDeltaPct,
      expectedTATMinutes: measuredTatMinutes,
      tatComparisonNote:
        measuredTatMinutes !== null
          ? `Đo trực tiếp từ LIS/PACS (Chuẩn khoa: 45 phút)`
          : "Chưa có dữ liệu đo TAT trực tiếp từ LIS/PACS — hiển thị định mức SLA theo khung giờ",
      dailyForecasts,
      hourlyRostering: hourlyRosteringByDay[peakItem.dayOfWeek] || hourlyRosteringByDay["Thứ Hai"],
      hourlyRosteringByDay,
      departmentBreakdown: {
        cdha: cdhaTotal,
        xetNghiem: xnTotal,
        thamDoChucNang: tdcnTotal,
      },
      departmentSharePercentages: {
        xetNghiem: xnPct,
        cdha: cdhaPct,
        thamDoChucNang: tdcnPct,
      },
      tatOptimizationInsights:
        totalPredictedWeek > 0
          ? [
              `Dự báo tổng lưu lượng tuần tới khoảng ${totalPredictedWeek.toLocaleString("vi-VN")} ca dựa trên trung bình theo thứ thực tế từ Google Sheet.`,
              `Ngày cao điểm nhất là ${peakItem.dayOfWeek} (~${peakItem.predictedTotal.toLocaleString("vi-VN")} ca); hiện có ${activeStaffTotal} nhân sự hoạt động (${leaveTodayCount} người nghỉ hôm nay).`,
            ]
          : [
              "Hiện chưa đủ dữ liệu số ca theo ngày để lập chuỗi dự báo. Hãy đồng bộ Google Sheet Báo cáo Giao ban để AI tự động tính toán dự báo chính xác.",
            ],
    };

    const ai = getGeminiClient();
    if (ai && effectiveContext && totalPredictedWeek > 0) {
      try {
        const systemInstruction = `Bạn là Chuyên gia Tối ưu hóa Vận hành Y tế. Dựa trên số liệu trung bình theo thứ thực tế của Khoa Cận Lâm Sàng dưới đây, hãy tạo 2-3 nhận xét tối ưu hóa TAT & phân bổ nhân sự ngắn gọn (không bịa số TAT nếu measuredTatMinutes = null).
Dữ liệu dự báo tính toán từ số liệu thực: ${JSON.stringify({
          totalPredictedWeek,
          peakDay: fallbackData.peakDay,
          departmentBreakdown: fallbackData.departmentBreakdown,
          activeStaffTotal,
          leaveTodayCount,
          measuredTatMinutes,
          overloadedRooms: (effectiveContext?.rooms?.items || []).filter((r: any) => r.utilizationRate >= 85),
        })}
Trả về JSON: { "tatOptimizationInsights": ["...", "..."] }`;

        const { text, model } = await generateGeminiResponse(ai, {
          contents: "Phân tích và trả về khuyến nghị tối ưu hóa TAT dạng JSON.",
          systemInstruction,
          responseMimeType: "application/json",
          thinkingLevel: ThinkingLevel.LOW,
        });
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed?.tatOptimizationInsights) && parsed.tatOptimizationInsights.length > 0) {
          fallbackData.tatOptimizationInsights = parsed.tatOptimizationInsights;
        }
        return res.json({ success: true, data: fallbackData, source: model });
      } catch {
        // Return computed real-data forecast
      }
    }

    return res.json({
      success: true,
      source: "live-data-engine",
      data: fallbackData,
    });
  } catch (error: any) {
    console.error("Error in /api/ai/workload-forecast:", error);
    res.status(500).json({ success: false, error: sanitizePublicServerError(error, "Internal AI Error") });
  }
});

// ==========================================
// PILLAR 3: ISO 15189 & SOP COPILOT (RAG AI)
// ==========================================
app.post("/api/ai/iso-copilot", requireAppAuth, async (req, res) => {
  try {
    const rawQuestion = String(req.body?.question || "").trim();
    if (!rawQuestion) {
      return res.status(400).json({ success: false, error: "Vui lòng nhập nội dung tra cứu ISO/SOP." });
    }
    if (rawQuestion.length > 4000) {
      return res.status(400).json({
        success: false,
        error: "Nội dung câu hỏi vượt quá giới hạn cho phép (tối đa 4.000 ký tự).",
      });
    }
    const question = rawQuestion;
    const { liveContext } = req.body || {};
    const rawContext = liveContext || telegramManager.getLiveContext();
    if (liveContext && (await canSessionUpdateGlobalContext(req))) {
      telegramManager.updateLiveContext(liveContext);
    }
    const authScope = await resolveAuthoritativeAiScope(req, rawContext);
    if (!authScope.ok) {
      return res.status(authScope.status).json({ success: false, error: authScope.error });
    }
    const effectiveContext = filterLiveContextByScope(authScope.rbacSafeContext, authScope.scope);

    const ai = getGeminiClient();
    const docsList = effectiveContext?.documents?.items || [];
    const blobMatches =
      authScope.scope.isDepartmentWide || authScope.scope.tier !== "staff"
        ? await searchHospitalDocumentsAndBlobs(question, docsList, { limit: 5 }).catch(() => [])
        : await searchHospitalDocumentsAndBlobs(
            question,
            docsList.filter((d: any) => {
              const t = String(d?.docType || d?.category || "").toLowerCase();
              return !t.includes("nhân sự") && !t.includes("chứng chỉ") && !t.includes("lương") && !t.includes("hr");
            }),
            { limit: 5 }
          ).catch(() => []);
    const docsDigest =
      docsList.length > 0
        ? `\nHỒ SƠ TÀI LIỆU / SOP HIỆN CÓ TRONG ỨNG DỤNG (${docsList.length} tài liệu):\n` +
          docsList
            .map(
              (d: any) =>
                `- [${d.code || d.docType}] ${d.title} (Phiên bản: ${d.version}, Hạn: ${d.expirationDate || "Không thời hạn"}${d.isExpired ? " - ĐÃ HẾT HẠN" : ""}) ${d.note ? `| Ghi chú: ${d.note}` : ""}`
            )
            .join("\n")
        : "";
    const extractedBlobDigest =
      blobMatches.length > 0
        ? `\nNỘI DUNG TRÍCH XUẤT TỪ FILE TÀI LIỆU THỰC TẾ ĐÃ TẢI LÊN (${blobMatches.length} tệp liên quan):\n` +
          blobMatches
            .map(
              (m) =>
                `--- Tệp: ${m.title} (${m.code || m.docType}${m.filename ? ` / ${m.filename}` : ""}) ---\n${m.snippet || "(Không có đoạn trích)"}`
            )
            .join("\n\n")
        : "";

    if (ai) {
      try {
        const systemInstruction = `Bạn là "AI ISO & SOP Copilot" - Trợ lý chuyên trách Tiêu chuẩn ISO 15189:2022, An toàn bức xạ và Quy trình Thao tác Chuẩn (SOP) của Khoa Cận Lâm Sàng.
Hãy dựa vào KHO TÀI LIỆU SOP NỘI BỘ, DANH SÁCH HỒ SƠ THỰC TẾ và NỘI DUNG TỆP ĐÍNH KÈM TRÍCH XUẤT dưới đây để giải đáp chính xác (trích dẫn đúng mã SOP và tên tài liệu):
${BUILTIN_SOP_KB}
${docsDigest}
${extractedBlobDigest}

Trả về JSON:
{
  "content": "Lời giải đáp chi tiết...",
  "references": [
    {
      "sopCode": "Mã SOP",
      "isoClause": "Điều khoản ISO liên quan",
      "title": "Tên quy trình",
      "category": "XÉT NGHIỆM|CĐHA|NỘI SOI|AN TOÀN BỨC XẠ|KIỂM SOÁT NHIỄM KHUẨN|QUẢN LÝ THIẾT BỊ",
      "effectiveDate": "2025-01-01"
    }
  ],
  "actionChecklist": ["Bước 1: ...", "Bước 2: ..."],
  "warningNote": "Lưu ý an toàn...",
  "urgencyLevel": "URGENT|NORMAL|HIGH_RISK"
}`;

        const { text, model } = await generateGeminiResponse(ai, {
          contents: `Câu hỏi của nhân viên: "${question}"`,
          systemInstruction,
          responseMimeType: "application/json",
          thinkingLevel: ThinkingLevel.LOW,
        });

        const parsed = JSON.parse(text);
        if (parsed && parsed.content) {
          return res.json({ success: true, data: parsed, source: model });
        }
      } catch {
        // fallback below
      }
    }

    const qLower = String(question || "").toLowerCase();
    let sampleResp = {
      content:
        blobMatches.length > 0
          ? `Tìm thấy ${blobMatches.length} tài liệu phù hợp trong kho hồ sơ Khoa Cận Lâm Sàng:\n` +
            blobMatches
              .map(
                (m) =>
                  `• [${m.code || m.docType}] ${m.title}: ${m.snippet || "Hồ sơ đang lưu trữ trong hệ thống."}`
              )
              .join("\n")
          : `Theo tiêu chuẩn ISO 15189:2022 và kho hồ sơ Khoa Cận Lâm Sàng (hiện lưu trữ ${docsList.length} tài liệu), nhân viên cần tuân thủ đúng mã SOP và quy định thời gian trả kết quả của khoa.`,
      references:
        blobMatches.length > 0
          ? blobMatches.slice(0, 3).map((m) => ({
              sopCode: m.code || m.docId,
              isoClause: m.docType || "Hồ sơ nội bộ Khoa CLS",
              title: m.title,
              category: "XÉT NGHIỆM" as const,
              effectiveDate: m.expirationDate || "Hiệu lực hiện hành",
            }))
          : [
              {
                sopCode: "SOP-CLS-QC-01",
                isoClause: "ISO 15189:2022 Điều 7.3.7",
                title: "Tiêu chuẩn thời gian trả kết quả xét nghiệm khẩn (STAT TAT)",
                category: "XÉT NGHIỆM" as const,
                effectiveDate: "2025-01-01",
              },
            ],
      actionChecklist: [
        "1. Kiểm tra mã hiệu SOP hiệu lực mới nhất trong phân hệ Hồ Sơ & Quy Trình ISO",
        "2. Tuân thủ đúng định mức TAT khẩn (Troponin <= 30p, ABG <= 15p)",
        "3. Ghi nhận và báo ngay giá trị nguy hiểm (Critical Value) cho khoa lâm sàng",
      ],
      warningNote: "Luôn sử dụng phiên bản SOP còn hiệu lực mới nhất trong kho hồ sơ khoa.",
      urgencyLevel: "NORMAL" as "NORMAL" | "URGENT" | "HIGH_RISK",
    };

    if (qLower.includes("tràn") || qLower.includes("hóa chất") || qLower.includes("cobas")) {
      sampleResp = {
        content: `Quy trình xử lý sự cố tràn đổ hóa chất được thực hiện theo SOP-CLS-XN-04 (ISO 15189:2022 Điều 6.4). Lập tức cách ly hiện trường và sử dụng bộ Spill Kit chuyên dụng.`,
        references: [
          {
            sopCode: "SOP-CLS-XN-04",
            isoClause: "ISO 15189:2022 Điều 6.4",
            title: "Quy trình xử lý sự cố tràn đổ hóa chất & chất thải nguy hại",
            category: "XÉT NGHIỆM",
            effectiveDate: "2025-01-01",
          },
        ],
        actionChecklist: [
          "Bước 1: Cách ly bán kính 2 mét, bật thông gió tối đa.",
          "Bước 2: Đeo đầy đủ PPE cấp 2 (găng nitrile dày, kính bảo hộ, khẩu trang N95, áo choàng).",
          "Bước 3: Dùng bộ Spill Kit phủ quây tròn từ ngoài viền vào tâm vệt tràn.",
          "Bước 4: Thu gom vào túi vàng nguy hại hóa học, khử khuẩn bằng Presept 0.5% hoặc cồn 70°.",
          "Bước 5: Lập biên bản BM-SOP-04-02 gửi ĐDT và Phòng QLCL trong vòng 2 giờ.",
        ],
        warningNote: "Tuyệt đối không dùng giẻ lau thông thường hoặc xịt nước trực tiếp vào hóa chất.",
        urgencyLevel: "HIGH_RISK",
      };
    }

    return res.json({ success: true, source: "live-data-engine", data: sampleResp });
  } catch (error: any) {
    console.error("Error in /api/ai/iso-copilot:", error);
    res.status(500).json({ success: false, error: sanitizePublicServerError(error, "Internal AI Error") });
  }
});

// ==========================================
// PILLAR 4: PREDICTIVE MAINTENANCE AI
// ==========================================
function buildRecommendedSparePartsForEquipment(eq: any, soonestDays: number, unresolvedRepairs: number): string[] {
  const nameLower = `${String(eq.name || "")} ${String(eq.category || "")} ${String(eq.model || "")}`.toLowerCase();
  const parts: string[] = [];

  if (nameLower.includes("ct") || nameLower.includes("cắt lớp")) {
    parts.push("Bộ lọc dầu làm mát bóng X-quang");
    parts.push("Dây cáp cao áp & Cân chỉnh Detector");
  } else if (nameLower.includes("mri") || nameLower.includes("cộng hưởng")) {
    parts.push("Khí Heli lỏng làm lạnh Cryo");
    parts.push("Bộ lọc cuộn thu RF Coil");
  } else if (nameLower.includes("x-quang") || nameLower.includes("x quang")) {
    parts.push("Bóng đèn chuẩn trực (Collimator Lamp)");
    parts.push("Pin & Cáp kết nối tấm DR");
  } else if (nameLower.includes("siêu âm")) {
    parts.push("Đầu dò siêu âm / Lớp màng bảo vệ");
    parts.push("Bộ lọc bụi quạt nguồn & Gel dẫn âm");
  } else if (nameLower.includes("nội soi")) {
    parts.push("Van hút / Van bơm khí-nước nội soi");
    parts.push("Bóng đèn Xenon nguồn sáng");
  } else if (nameLower.includes("sinh hóa") || nameLower.includes("cobas") || nameLower.includes("huyết học") || nameLower.includes("xét nghiệm") || nameLower.includes("miễn dịch")) {
    parts.push("Kim hút mẫu / Kim hút hóa chất");
    parts.push("Cuvet phản ứng & Bộ lọc nước RO/ISE");
  } else if (nameLower.includes("điện tim")) {
    parts.push("Bộ cáp điện cực chi & điện cực ngực");
  } else {
    parts.push("Bộ vật tư tiêu hao bảo dưỡng định kỳ");
  }

  if (unresolvedRepairs > 0) {
    parts.unshift("Vật tư xử lý sự cố tồn đọng");
  }
  if (soonestDays <= 20) {
    parts.push("Bộ chuẩn kiểm định / Hiệu chuẩn định kỳ");
  }

  return Array.from(new Set(parts)).slice(0, 3);
}

app.post("/api/ai/predictive-maintenance", requireAppAuth, async (req, res) => {
  try {
    const { equipmentItems, liveContext } = req.body || {};
    const effectiveContext = liveContext || telegramManager.getLiveContext();
    if (liveContext && (await canSessionUpdateGlobalContext(req))) {
      telegramManager.updateLiveContext(liveContext);
    }

    const authScope = await resolveAuthoritativeAiScope(req, effectiveContext);
    if (!authScope.ok) {
      return res.status(authScope.status).json({ success: false, error: authScope.error });
    }
    const { scope: actorScope, rooms, departments } = authScope;

    const allRawEq: any[] =
      Array.isArray(equipmentItems) && equipmentItems.length > 0
        ? equipmentItems
        : effectiveContext?.equipment?.items || [];

    const rawEq =
      actorScope.isDepartmentWide || actorScope.tier === "staff"
        ? allRawEq
        : allRawEq.filter((eq: any) => canActorViewEquipmentOrRoom(actorScope, eq, rooms, departments));

    const todayMs = Date.now();
    const mappedList = rawEq.map((eq: any) => {
      const toggles = eq.trackingToggles || {};
      const nextMaintMs =
        toggles.maintenance !== false && eq.nextMaintenanceDate
          ? Date.parse(eq.nextMaintenanceDate)
          : NaN;
      const calibMs =
        toggles.calibration !== false
          ? eq.calibrationExpiry
            ? Date.parse(eq.calibrationExpiry)
            : eq.calibrationDate
            ? Date.parse(eq.calibrationDate)
            : NaN
          : NaN;
      const radMs =
        toggles.radiation !== false && eq.radiationSurveyExpiry
          ? Date.parse(eq.radiationSurveyExpiry)
          : NaN;
      const permitMs =
        toggles.permit !== false && eq.operatingPermitExpiry
          ? Date.parse(eq.operatingPermitExpiry)
          : NaN;

      const minDueDays = [nextMaintMs, calibMs, radMs, permitMs]
        .filter((t) => !Number.isNaN(t))
        .map((t) => Math.round((t - todayMs) / (1000 * 60 * 60 * 24)));

      const soonestDays = minDueDays.length > 0 ? Math.min(...minDueDays) : 90;

      const repairHistory = Array.isArray(eq.repairHistory) ? eq.repairHistory : [];
      const maintenanceHistory = Array.isArray(eq.maintenanceHistory) ? eq.maintenanceHistory : [];
      const unresolvedRepairs =
        typeof eq.unresolvedRepairs === "number"
          ? eq.unresolvedRepairs
          : repairHistory.filter((r: any) => r?.status && r.status !== "Đã khôi phục").length;
      const repairCount = repairHistory.length;
      const maintenanceCount = maintenanceHistory.length;

      let riskLevel: "CRITICAL_RISK" | "HIGH_RISK" | "MODERATE_RISK" | "HEALTHY" = "HEALTHY";
      let failureProbabilityPct = 10 + Math.min(20, repairCount * 4);
      let healthScore = Math.max(72, 95 - repairCount * 4);

      if (eq.isLockedOut || eq.status === "Sự cố hỏng hóc" || unresolvedRepairs > 0 || soonestDays < 0) {
        riskLevel = "CRITICAL_RISK";
        failureProbabilityPct = Math.min(96, 78 + unresolvedRepairs * 6);
        healthScore = Math.max(15, 42 - unresolvedRepairs * 8);
      } else if (
        eq.status === "Cần bảo trì" ||
        eq.status === "Đang hiệu chuẩn" ||
        eq.status === "Tạm ngưng" ||
        soonestDays <= 15
      ) {
        riskLevel = "HIGH_RISK";
        failureProbabilityPct = 58 + Math.min(18, repairCount * 3);
        healthScore = Math.max(45, 64 - repairCount * 3);
      } else if (soonestDays <= 35 || repairCount >= 3) {
        riskLevel = "MODERATE_RISK";
        failureProbabilityPct = 34 + Math.min(15, repairCount * 3);
        healthScore = Math.max(62, 78 - repairCount * 2);
      }

      const lastMaintMs = eq.lastMaintenanceDate ? Date.parse(eq.lastMaintenanceDate) : NaN;
      const daysSinceLastMaintenance = !Number.isNaN(lastMaintMs)
        ? Math.max(0, Math.round((todayMs - lastMaintMs) / (1000 * 60 * 60 * 24)))
        : 0;

      const installMs = eq.installationDate ? Date.parse(eq.installationDate) : NaN;
      const installedYear = !Number.isNaN(installMs)
        ? new Date(installMs).getFullYear()
        : eq.yearOfManufacture || new Date().getFullYear();

      const partsToOrder =
        riskLevel !== "HEALTHY" || soonestDays <= 35 || unresolvedRepairs > 0
          ? buildRecommendedSparePartsForEquipment(eq, soonestDays, unresolvedRepairs)
          : [];

      return {
        id: eq.id,
        name: eq.name,
        code: eq.code,
        model: eq.model || "Chưa cập nhật",
        department: eq.category || "Khoa CLS",
        room: eq.room || "Chưa phân phòng",
        installedYear,
        totalOperatingHours: 0,
        cumulativeCases: 0,
        daysSinceLastMaintenance,
        maintenanceCount,
        repairCount,
        unresolvedRepairCount: unresolvedRepairs,
        sensorTempC: null,
        sensorHumidityPct: null,
        iotSensorConnected: false,
        failureProbabilityPct,
        healthScore,
        riskLevel,
        criticalComponent:
          eq.lockoutReason ||
          (unresolvedRepairs > 0
            ? `Có ${unresolvedRepairs} phiếu sửa chữa chưa hoàn tất`
            : soonestDays < 0
            ? `Đã quá hạn kiểm định/bảo trì ${Math.abs(soonestDays)} ngày`
            : soonestDays <= 30
            ? `Sắp đến hạn bảo trì/kiểm định sau ${soonestDays} ngày`
            : "Vận hành bình thường theo lịch định kỳ"),
        componentRULDays: Math.max(1, soonestDays),
        predictedFailureWindow:
          soonestDays < 0
            ? "Quá hạn — Cần xử lý ngay"
            : soonestDays <= 15
            ? `${soonestDays} ngày tới`
            : "> 30 ngày",
        recommendedAction:
          riskLevel === "CRITICAL_RISK"
            ? `Ưu tiên xử lý ngay cho ${eq.name} (${eq.room}). Liên hệ KTV phụ trách: ${eq.assignedTechnician || "TBYT"}.`
            : riskLevel === "HIGH_RISK"
            ? `Lên lịch bảo trì / hiệu chuẩn trong ${Math.max(1, soonestDays)} ngày tới.`
            : "Duy trì theo dõi và bảo dưỡng định kỳ theo SOP.",
        partsToOrder,
        estimatedDowntimeHoursIfFailed: riskLevel === "CRITICAL_RISK" ? 24 : 8,
      };
    });

    const criticalRiskCount = mappedList.filter((e) => e.riskLevel === "CRITICAL_RISK").length;
    const highRiskCount = mappedList.filter((e) => e.riskLevel === "HIGH_RISK").length;
    const healthyCount = mappedList.filter((e) => e.riskLevel === "HEALTHY").length;
    const avgHealth =
      mappedList.length > 0
        ? Math.round(mappedList.reduce((s, e) => s + e.healthScore, 0) / mappedList.length)
        : 100;

    const computedSummary = {
      totalMonitoredEquipment: mappedList.length,
      criticalRiskCount,
      highRiskCount,
      healthyCount,
      avgDepartmentHealthScore: avgHealth,
      urgentPartsAlertsCount: criticalRiskCount + highRiskCount,
      equipmentList: mappedList.sort((a, b) => a.healthScore - b.healthScore),
    };

    return res.json({
      success: true,
      source: "live-data-engine",
      data: computedSummary,
    });
  } catch (error: any) {
    console.error("Error in /api/ai/predictive-maintenance:", error);
    res.status(500).json({ success: false, error: sanitizePublicServerError(error, "Internal AI Error") });
  }
});

// JSON 404 & Malformed Payload Middleware for /api/* (before SPA fallback)
app.use("/api", (_req, res) => {
  res.status(404).json({
    success: false,
    error: "Không tìm thấy đường dẫn API.",
  });
});

app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) {
    return next(err);
  }
  if (err?.type === "entity.parse.failed" || (err instanceof SyntaxError && "body" in err)) {
    return res.status(400).json({
      success: false,
      error: "Dữ liệu JSON gửi lên không hợp lệ.",
    });
  }
  if (err?.type === "entity.too.large") {
    return res.status(413).json({
      success: false,
      error: "Dung lượng dữ liệu gửi lên vượt quá giới hạn cho phép.",
    });
  }
  if (req.path.startsWith("/api/") || req.originalUrl.startsWith("/api/")) {
    console.error("[Server] Unhandled API error:", err?.message || err);
    return res.status(500).json({
      success: false,
      error: sanitizePublicServerError(err, "Đã xảy ra lỗi xử lý trên máy chủ."),
    });
  }
  return next(err);
});

// Vite Middleware setup for Development vs Production
async function startServer() {
  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const hmrDisabled = process.env.DISABLE_HMR === "true";
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: hmrDisabled ? false : { server: httpServer },
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(
      express.static(distPath, {
        index: false,
        setHeaders: (res, filePath) => {
          const headers = getStaticAssetCacheHeaders(filePath);
          for (const [key, value] of Object.entries(headers)) {
            res.setHeader(key, value);
          }
        },
      })
    );
    app.get("/{*splat}", (_req, res) => {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const server = httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`[CLS WorkHub Full-Stack Server] running on http://0.0.0.0:${PORT}`);
    void (async () => {
      try {
        const storedTg = await loadStoredTelegramSettingsFromDb();
        if (storedTg && storedTg.botToken && storedTg.enabled && !telegramManager.getStatus().configured) {
          telegramManager.configure(storedTg, false);
        }
      } catch {
        // ignore startup Telegram autoload error
      } finally {
        setDbFailoverAlertNotifier(async (evt) => {
          try {
            if (!telegramManager.getStatus().configured) return;
            const icon = evt.eventType === "both_dbs_failed" ? "🚨" : "⚠️";
            const msg = `${icon} **[CẢNH BÁO CSDL]**\n• Sự kiện: ${evt.fromState} → **${evt.toState}**\n• Phân loại: \`${evt.category}\`\n• Chi tiết: ${evt.detail}\n• Thời điểm: ${new Date(evt.atMs).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })}`;
            const defaultChatId = String(process.env.TELEGRAM_DEFAULT_CHAT_ID || "").trim();
            if (defaultChatId && typeof (telegramManager as { sendMessage?: (chatId: string, text: string) => Promise<unknown> }).sendMessage === "function") {
              await (telegramManager as { sendMessage: (chatId: string, text: string) => Promise<unknown> }).sendMessage(defaultChatId, msg);
            }
          } catch {
            // Never fail failover because of Telegram notification errors
          }
        });
        startScheduledAlertsEngine();
        startLeaveSheetAutoSyncEngine();
        startDbIncrementalSyncEngine();
        startDbFailoverMonitor();
      }
    })();
  });

  let shuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[CLS WorkHub] Received ${signal}, closing Telegram polling & HTTP server...`);
    stopScheduledAlertsEngine();
    stopLeaveSheetAutoSyncEngine();
    stopDbIncrementalSyncEngine();
    stopDbFailoverMonitor();
    try {
      await telegramManager.shutdown();
    } catch {
      // ignore shutdown error
    }
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 1500).unref();
  };

  process.on("SIGINT", () => void gracefulShutdown("SIGINT"));
  process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
}

startServer();
