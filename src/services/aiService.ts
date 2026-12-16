import {
  MorningBriefingData,
  WorkloadForecastResponse,
  ISOCopilotChatMessage,
  PredictiveMaintenanceSummary,
  SmartAssistantMessage,
  TelegramBotStatus,
  TelegramExclusivityReport,
  TelegramPairingCodeResponse,
  TelegramPairingStatusResponse
} from '../types/aiEcosystem';
import type {
  AIDetailedMeetingMinutesReport,
  MeetingItem,
  ScheduledAlertChannel,
  ScheduledAlertHistoryItem,
  ScheduledAlertPreviewResult,
  ScheduledAlertRuleConfig,
  ScheduledAlertRuleId
} from '../types/hospital';
import type { MeetingTechniqueStatsBundle } from '../utils/meetingReportStats';
import { buildLiveHospitalContext, syncLiveContextToServer } from './aiContextService';
import { postgresSyncService } from './postgresSyncService';
import { storageService } from './storageService';
import {
  clearHttpRateLimit,
  isRateLimitCooldownActive,
  markHttpRateLimited
} from '../utils/networkRateLimit';

export const aiService = {
  /**
   * Flagship Smart Virtual Assistant: Synthesizes all real live app data + SOPs via Gemini 4
   */
  async askSmartAssistant(
    question: string,
    history: SmartAssistantMessage[] = [],
    options?: { useWebSearch?: boolean }
  ): Promise<SmartAssistantMessage> {
    const liveContext = buildLiveHospitalContext();
    const currentUser = storageService.getCurrentUser();
    const settings = storageService.getSettings();
    const learnedMemories = storageService.getAssistantMemories();
    const useWebSearch =
      options?.useWebSearch !== undefined
        ? options.useWebSearch
        : settings.aiWebSearchEnabled !== false;

    const response = await fetch('/api/ai/assistant-chat', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({
        question,
        history: history.slice(-8).map(m => ({ sender: m.sender, content: m.content })),
        liveContext,
        learnedMemories,
        useWebSearch,
        userId: currentUser?.id,
        userName: currentUser?.name || 'Cán bộ Khoa CLS',
        linkedStaffUserId: currentUser?.linkedStaffUserId
      })
    });

    const json = await response.json();
    if (!response.ok || !json.success || !json.data) {
      throw new Error(json?.error || `Lỗi máy chủ AI (HTTP ${response.status})`);
    }

    const d = json.data;
    let newlyLearnedNote: string | undefined;
    if (d.newlyLearnedMemory && d.newlyLearnedMemory.content) {
      storageService.addAssistantMemory({
        content: d.newlyLearnedMemory.content,
        category: d.newlyLearnedMemory.category || 'fact',
        source: 'auto'
      });
      newlyLearnedNote = d.newlyLearnedMemory.content;
    }

    return {
      id: `ast-${Date.now()}`,
      sender: 'assistant',
      timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
      content: d.answer,
      highlightedMetrics: d.highlightedMetrics || [],
      actionChecklist: d.actionChecklist || [],
      dataSourcesUsed: d.dataSourcesUsed || [],
      webSources: Array.isArray(d.webSources) ? d.webSources : [],
      searchQueries: Array.isArray(d.searchQueries) ? d.searchQueries : [],
      usedWebSearch: Boolean(d.usedWebSearch),
      newlyLearnedNote,
      suggestedFollowUps: d.suggestedFollowUps || [],
      modelUsed: d.modelUsed || json.source || 'gemini-4-hydrogen',
      usedLiveContext: Boolean(d.usedLiveContext),
      aiWarning: d.aiWarning
    };
  },

  /**
   * Telegram Bot status & config/test helpers
   */
  async getTelegramBotStatus(force = false): Promise<TelegramBotStatus | null> {
    if (!force && isRateLimitCooldownActive()) return null;
    try {
      const res = await fetch('/api/telegram/status', {
        headers: postgresSyncService.getAuthHeaders(),
        credentials: 'include'
      });
      if (res.status === 429) {
        markHttpRateLimited(res.headers.get('retry-after'));
        return null;
      }
      if (!res.ok) return null;
      clearHttpRateLimit();
      const json = await res.json();
      return json?.success ? (json.data as TelegramBotStatus) : null;
    } catch {
      return null;
    }
  },

  async saveTelegramConfig(params: {
    botToken?: string;
    clearToken?: boolean;
    defaultChatId?: string;
    enabled?: boolean;
  }): Promise<{
    hasBotToken: boolean;
    tokenHint?: string;
    status?: TelegramBotStatus;
  }> {
    const cleanToken = typeof params.botToken === 'string' ? params.botToken.trim() : '';
    const cleanChatId = typeof params.defaultChatId === 'string' ? params.defaultChatId.trim() : '';
    const qaEnabled = params.enabled !== false;

    const liveContext = buildLiveHospitalContext();
    const res = await fetch('/api/telegram/config', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({
        botToken: cleanToken || undefined,
        clearToken: Boolean(params.clearToken),
        defaultChatId: cleanChatId,
        enabled: qaEnabled,
        liveContext
      })
    });
    const json = await res.json();
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || 'Không thể lưu cấu hình Telegram Bot');
    }

    const current = storageService.getSettings();
    storageService.saveSettings({
      ...current,
      telegramBotToken: '',
      hasTelegramBotToken: Boolean(json.hasBotToken),
      telegramBotTokenHint: String(json.tokenHint || ''),
      defaultTelegramChatId: cleanChatId,
      telegramQaEnabled: qaEnabled
    });

    return {
      hasBotToken: Boolean(json.hasBotToken),
      tokenHint: json.tokenHint,
      status: json.status as TelegramBotStatus | undefined
    };
  },

  async sendTelegramTestMessage(params: {
    botToken?: string;
    defaultChatId?: string;
    customMessage?: string;
  }): Promise<{
    messageCount: number;
    targetChatId: string;
    status?: TelegramBotStatus;
  }> {
    const res = await fetch('/api/telegram/send-test-message', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({
        botToken: params.botToken || '',
        defaultChatId: params.defaultChatId || '',
        customMessage: params.customMessage || ''
      })
    });
    const json = await res.json();
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || 'Không thể gửi tin nhắn thử qua Telegram');
    }
    return {
      messageCount: Number(json.messageCount || 1),
      targetChatId: String(json.targetChatId || params.defaultChatId || ''),
      status: json.status as TelegramBotStatus | undefined
    };
  },

  async testTelegramBot(params: {
    botToken?: string;
    defaultChatId?: string;
    enabled?: boolean;
  }): Promise<{
    botUsername?: string;
    botFirstName?: string;
    messageSent: boolean;
    status?: TelegramBotStatus;
  }> {
    const liveContext = buildLiveHospitalContext();
    const res = await fetch('/api/telegram/test', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({
        botToken: params.botToken || '',
        defaultChatId: params.defaultChatId || '',
        enabled: params.enabled !== false,
        liveContext
      })
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      throw new Error(json?.error || 'Không thể kết nối Telegram Bot');
    }
    return {
      botUsername: json.data?.botUsername,
      botFirstName: json.data?.botFirstName,
      messageSent: Boolean(json.data?.messageSent),
      status: json.status
    };
  },

  async detectTelegramChats(botToken?: string): Promise<
    Array<{ chatId: string; title: string; type: string; username?: string; lastSeenAt: string }>
  > {
    const res = await fetch('/api/telegram/detect-chats', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({ botToken: botToken || '' })
    });
    const rawText = await res.text();
    let json: any = null;
    try {
      json = rawText ? JSON.parse(rawText) : null;
    } catch {
      throw new Error(`Máy chủ trả về phản hồi không hợp lệ (HTTP ${res.status}). Vui lòng thử lại.`);
    }
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || `Không thể dò danh sách Chat ID từ Telegram (HTTP ${res.status})`);
    }
    return Array.isArray(json.data) ? json.data : [];
  },

  async pauseTelegramPolling(): Promise<TelegramBotStatus | null> {
    const res = await fetch('/api/telegram/pause', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include'
    });
    const json = await res.json();
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || 'Không thể tạm dừng lắng nghe Telegram');
    }
    return (json.data as TelegramBotStatus) || null;
  },

  async retryTelegramPolling(params?: {
    botToken?: string;
    defaultChatId?: string;
  }): Promise<TelegramBotStatus | null> {
    const liveContext = buildLiveHospitalContext();
    const res = await fetch('/api/telegram/retry', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({
        botToken: params?.botToken,
        defaultChatId: params?.defaultChatId,
        liveContext
      })
    });
    const json = await res.json();
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || 'Không thể kết nối lại Telegram Bot');
    }
    return (json.data as TelegramBotStatus) || null;
  },

  async verifyTelegramExclusivity(botToken?: string): Promise<{
    report: TelegramExclusivityReport;
    status?: TelegramBotStatus;
  }> {
    const res = await fetch('/api/telegram/verify-exclusivity', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({ botToken })
    });
    const json = await res.json();
    if (!res.ok || !json?.success || !json?.data) {
      throw new Error(json?.error || 'Không thể kiểm tra trạng thái độc quyền Bot Telegram');
    }
    return {
      report: json.data as TelegramExclusivityReport,
      status: json.status as TelegramBotStatus | undefined
    };
  },

  async syncContextNow(): Promise<boolean> {
    return syncLiveContextToServer(true);
  },

  async createTelegramPairingCode(): Promise<TelegramPairingCodeResponse> {
    await syncLiveContextToServer(true).catch(() => false);
    const res = await fetch('/api/telegram/pairing-code', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({})
    });
    const json = await res.json();
    if (!res.ok || !json?.success || !json?.data) {
      throw new Error(json?.error || 'Không thể tạo mã xác thực OTP Telegram');
    }
    return json.data as TelegramPairingCodeResponse;
  },

  async getTelegramPairingStatus(): Promise<TelegramPairingStatusResponse> {
    const res = await fetch('/api/telegram/pairing-status', {
      headers: postgresSyncService.getAuthHeaders(),
      credentials: 'include'
    });
    const json = await res.json();
    if (!res.ok || !json?.success || !json?.data) {
      throw new Error(json?.error || 'Không thể tải trạng thái xác thực Telegram cá nhân');
    }
    return json.data as TelegramPairingStatusResponse;
  },

  async revokeTelegramPairing(senderId: string): Promise<void> {
    const res = await fetch(`/api/telegram/pairing/${encodeURIComponent(senderId)}`, {
      method: 'DELETE',
      headers: postgresSyncService.getAuthHeaders(),
      credentials: 'include'
    });
    const json = await res.json();
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || 'Không thể hủy liên kết Telegram');
    }
  },

  /**
   * Pillar 1: Generate or retrieve AI Morning Executive Briefing (Real Live Context)
   */
  async generateMorningBriefing(params: {
    reportDate: string;
    totalCases?: number;
    diffPercentage?: number;
    bhytPercentage?: number;
    vienPhiPercentage?: number;
    hotspots?: any[];
    equipmentStatus?: any[];
  }): Promise<MorningBriefingData> {
    const liveContext = buildLiveHospitalContext();

    const response = await fetch('/api/ai/morning-briefing', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({
        reportDate: params.reportDate,
        yesterdayStats: {
          totalCases: params.totalCases,
          diffPercentage: params.diffPercentage,
          bhytPercentage: params.bhytPercentage,
          vienPhiPercentage: params.vienPhiPercentage
        },
        liveContext
      })
    });

    const json = await response.json();
    if (!response.ok || !json.success || !json.data) {
      throw new Error(json?.error || 'Không thể tổng hợp báo cáo giao ban sáng');
    }

    const d = json.data;
    return {
      id: `brief-${Date.now()}`,
      reportDate: params.reportDate,
      generatedAt: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
      headline: d.headline,
      executiveSummary: d.executiveSummary,
      metrics: d.metrics,
      hotspots: d.hotspots || [],
      equipmentIssues: d.equipmentIssues || [],
      staffingRecommendations: d.staffingRecommendations || [],
      actionChecklist: d.actionChecklist || []
    };
  },

  /**
   * Generate AI Detailed Meeting Minutes synthesizing minutes + period technique statistics
   */
  async generateDetailedMeetingMinutes(params: {
    meeting: MeetingItem;
    clientStats?: MeetingTechniqueStatsBundle | null;
  }): Promise<AIDetailedMeetingMinutesReport> {
    const response = await fetch('/api/ai/meeting-detailed-minutes', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({
        meeting: params.meeting,
        clientStats: params.clientStats || null,
      }),
    });

    const json = await response.json().catch(() => ({}));
    if (!response.ok || !json?.success || !json?.data) {
      throw new Error(json?.error || 'Không thể tạo biên bản chi tiết cuộc họp bằng AI.');
    }
    return json.data as AIDetailedMeetingMinutesReport;
  },

  /**
   * Pillar 2: Predictive Workload Forecasting & Rostering (Real Live Context)
   */
  async getWorkloadForecast(): Promise<WorkloadForecastResponse> {
    const liveContext = buildLiveHospitalContext();
    const response = await fetch('/api/ai/workload-forecast', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({ liveContext })
    });
    const json = await response.json();
    if (!response.ok || !json.success || !json.data) {
      throw new Error(json?.error || 'Không thể tính toán dự báo lưu lượng');
    }
    return json.data;
  },

  /**
   * Pillar 3: ISO 15189 & SOP Copilot (RAG Chat with Real Documents & SOP KB)
   */
  async askISOCopilot(question: string, history: ISOCopilotChatMessage[] = []): Promise<ISOCopilotChatMessage> {
    const liveContext = buildLiveHospitalContext();
    const response = await fetch('/api/ai/iso-copilot', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({
        question,
        chatHistory: history.slice(-6),
        liveContext
      })
    });
    const json = await response.json();
    if (!response.ok || !json.success || !json.data) {
      throw new Error(json?.error || 'Không thể tra cứu SOP & ISO 15189');
    }
    return {
      id: `msg-${Date.now()}`,
      sender: 'assistant',
      timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
      content: json.data.content,
      references: json.data.references,
      actionChecklist: json.data.actionChecklist,
      warningNote: json.data.warningNote,
      urgencyLevel: json.data.urgencyLevel || 'NORMAL'
    };
  },

  /**
   * Pillar 4: Predictive Maintenance AI (Real Equipment Registry)
   */
  async getPredictiveMaintenanceSummary(): Promise<PredictiveMaintenanceSummary> {
    const liveContext = buildLiveHospitalContext();
    const equipmentItems = storageService.getEquipment();
    const response = await fetch('/api/ai/predictive-maintenance', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({ equipmentItems, liveContext })
    });
    const json = await response.json();
    if (!response.ok || !json.success || !json.data) {
      throw new Error(json?.error || 'Không thể phân tích bảo trì dự đoán');
    }
    return json.data;
  },

  /**
   * Fixed-Time Scheduled Alert System (06:00, 11:30, 13:02, 17:00 VN Time)
   */
  async getScheduledAlertStatus(): Promise<{
    vnNow: { dateISO: string; timeHHmm: string; dateTimeVN: string };
    rules: ScheduledAlertRuleConfig[];
    nextRuns?: Record<string, string>;
    history: ScheduledAlertHistoryItem[];
    telegramConfigured: boolean;
    hasBotToken: boolean;
    defaultChatId: string;
    telegramLastSuccessfulSentAt?: string;
    telegramLastError?: string;
  }> {
    const res = await fetch('/api/alerts/schedule-status', {
      headers: postgresSyncService.getAuthHeaders(),
      credentials: 'include'
    });
    const json = await res.json();
    if (!res.ok || !json.success || !json.data) {
      throw new Error(json?.error || 'Không thể tải cấu hình cảnh báo theo giờ cố định');
    }
    return json.data;
  },

  async saveScheduledAlertRules(rules: ScheduledAlertRuleConfig[]): Promise<ScheduledAlertRuleConfig[]> {
    const liveContext = buildLiveHospitalContext();
    const res = await fetch('/api/alerts/schedule-rules', {
      method: 'PUT',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({ rules, liveContext })
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      throw new Error(json?.error || 'Không thể lưu lịch cảnh báo tự động');
    }
    const savedRules = Array.isArray(json.rules) ? (json.rules as ScheduledAlertRuleConfig[]) : rules;
    const currentSettings = storageService.getSettings();
    storageService.saveSettings({
      ...currentSettings,
      scheduledAlertsConfig: savedRules
    });
    return savedRules;
  },

  async previewScheduledAlert(params: {
    ruleId: ScheduledAlertRuleId;
    targetDateVN?: string;
    equipmentWarningDays?: number;
    timeHHmmOverride?: string;
  }): Promise<ScheduledAlertPreviewResult> {
    const liveContext = buildLiveHospitalContext();
    const res = await fetch('/api/alerts/preview', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({
        ruleId: params.ruleId,
        targetDateVN: params.targetDateVN,
        equipmentWarningDays: params.equipmentWarningDays,
        timeHHmmOverride: params.timeHHmmOverride,
        liveContext
      })
    });
    const json = await res.json();
    if (!res.ok || !json.success || !json.data) {
      throw new Error(json?.error || 'Không thể tạo bản xem trước cảnh báo');
    }
    return json.data as ScheduledAlertPreviewResult;
  },

  async runScheduledAlertNow(params: {
    ruleId: ScheduledAlertRuleId;
    targetDateVN?: string;
    channelOverride?: ScheduledAlertChannel;
    customChatId?: string;
  }): Promise<{
    historyItem: ScheduledAlertHistoryItem;
    preview: ScheduledAlertPreviewResult;
  }> {
    const liveContext = buildLiveHospitalContext();
    const res = await fetch('/api/alerts/run-now', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({
        ruleId: params.ruleId,
        targetDateVN: params.targetDateVN,
        channelOverride: params.channelOverride,
        customChatId: params.customChatId,
        liveContext
      })
    });
    const json = await res.json();
    if (!res.ok) {
      throw new Error(json?.error || 'Không thể gửi cảnh báo ngay');
    }
    if (!json.historyItem || !json.preview) {
      throw new Error(json?.error || 'Phản hồi gửi cảnh báo không đầy đủ');
    }
    return {
      historyItem: json.historyItem as ScheduledAlertHistoryItem,
      preview: json.preview as ScheduledAlertPreviewResult
    };
  },

  async restoreDefaultScheduledAlertRules(): Promise<ScheduledAlertRuleConfig[]> {
    const res = await fetch('/api/alerts/schedule-rules/reset', {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({})
    });
    const json = await res.json();
    if (!res.ok || !json?.success || !Array.isArray(json.rules)) {
      throw new Error(json?.error || 'Không thể khôi phục cấu hình lịch mặc định');
    }
    const savedRules = json.rules as ScheduledAlertRuleConfig[];
    const currentSettings = storageService.getSettings();
    storageService.saveSettings({
      ...currentSettings,
      scheduledAlertsConfig: savedRules
    });
    return savedRules;
  },

  async retryScheduledAlertHistoryItem(historyId: string): Promise<{
    historyItem: ScheduledAlertHistoryItem;
    preview?: ScheduledAlertPreviewResult;
  }> {
    const liveContext = buildLiveHospitalContext();
    const res = await fetch(`/api/alerts/history/${encodeURIComponent(historyId)}/retry`, {
      method: 'POST',
      headers: postgresSyncService.getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({ liveContext })
    });
    const json = await res.json();
    if (!res.ok || !json?.historyItem) {
      throw new Error(json?.error || 'Không thể thử gửi lại thông báo');
    }
    return {
      historyItem: json.historyItem as ScheduledAlertHistoryItem,
      preview: json.preview as ScheduledAlertPreviewResult | undefined
    };
  }
};
