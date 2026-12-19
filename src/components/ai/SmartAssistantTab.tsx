import React, { useState, useRef, useEffect, useMemo } from 'react';
import {
  Bot,
  Send,
  Sparkles,
  RefreshCw,
  Copy,
  Check,
  CheckCircle2,
  Database,
  MessageCircle,
  AlertTriangle,
  Trash2,
  ArrowRight,
  User,
  Settings,
  Globe,
  Brain,
  ThumbsUp,
  ThumbsDown,
  Pencil,
  Plus,
  ExternalLink,
  X,
  Info,
  SlidersHorizontal,
  BarChart3,
  Search,
  Clock,
  ShieldCheck,
  FileCheck2,
  Bell,
  HelpCircle
} from 'lucide-react';
import {
  AiFeedbackAnalytics,
  AiFeedbackRating,
  IsolatedMemoryItem,
  PendingActionDraft,
  ProactiveOperationalInsight,
  SmartAssistantMessage,
  TelegramBotStatus,
  UserAiPreferences
} from '../../types/aiEcosystem';
import type {
  AnnouncementCategory,
  DepartmentAnnouncement,
  StaffProfile,
  TaskItem,
  TaskPriority,
  TaskType,
  User as AppUser
} from '../../types/hospital';
import { aiService } from '../../services/aiService';
import { buildLiveHospitalContext, LiveHospitalContextSnapshot } from '../../services/aiContextService';
import { storageService } from '../../services/storageService';
import { postgresSyncService } from '../../services/postgresSyncService';
import { REPORT_ARCHIVE_UPDATED_EVENT } from '../../services/reportArchiveService';
import { MarkdownContent } from '../common/MarkdownContent';
import { sanitizeExternalUrl } from '../../utils/safeUrl';

interface SmartAssistantTabProps {
  onShowToast?: (title: string, message: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
  onNavigateModule?: (module: string) => void;
}

const DEFAULT_PREFERENCES: UserAiPreferences = {
  userId: '',
  assistantName: 'Trợ Lý Chuyên Môn CLS',
  communicationStyle: 'chuyen_nghiep',
  detailLevel: 'can_bang',
  dateFormat: 'dd/MM/yyyy',
  numberFormat: 'vi-VN',
  proactiveAlertsEnabled: true,
  customInstructions: '',
  updatedAtMs: 0
};

const buildWelcomeMessage = (
  ctx: LiveHospitalContextSnapshot,
  memoriesCount: number,
  webEnabled: boolean,
  assistantName: string
): SmartAssistantMessage => {
  const latest = ctx.caseReports.latestRecordedDay;
  const latestText = latest
    ? `Ngày ghi nhận gần nhất là **${latest.dateLabel}** với **${latest.totalCases.toLocaleString('vi-VN')} ca** (BHYT: ${latest.bhytCases}, Nhân dân: ${latest.nhanDanCases}).`
    : `Hiện bộ nhớ chưa có ngày nào có số ca dương trong năm ${ctx.caseReports.activeYear}.`;

  const totalModulesSummary = [
    `${ctx.caseReports.monthlyTotals.length} tháng báo cáo`,
    `${ctx.equipment.totalCount} thiết bị`,
    `${ctx.rooms.roomsCount} phòng`,
    `${ctx.staff.totalCount} nhân sự`,
    `${ctx.tasks.totalCount} công việc`,
    `${ctx.documents.totalCount} SOP/ISO`,
    ctx.training?.totalCount ? `${ctx.training.totalCount} khóa CME` : null,
    ctx.integrations?.endpointsCount ? `${ctx.integrations.endpointsCount} kết nối HIS/LIS` : null
  ]
    .filter(Boolean)
    .join(', ');

  return {
    id: 'welcome-1',
    sender: 'assistant',
    timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
    content:
      `Xin chào **${ctx.currentUser.name || 'bạn'}**! Tôi là **${assistantName}**.\n\n` +
      `Tôi đang đọc hiểu đồng thời **toàn bộ ứng dụng CLS WorkHub & Internet** theo đúng phân quyền tài khoản của bạn:\n` +
      `• **Dữ liệu thực tế toàn khoa**: ${totalModulesSummary}. ${latestText}\n` +
      `• **Phân tích chuyên sâu & Kiểm soát xung đột**: Tự hiểu thuật ngữ viết tắt y tế (CĐHA, XN, TDCN, ATBX, IQC, EQC, TAT...), ghi nhớ ngữ cảnh nối tiếp, xếp hạng phép năm theo bộ phận, phát hiện xung đột lịch trực & nghỉ phép.\n` +
      `• **Bộ nhớ riêng biệt (${memoriesCount} mục) & Xác nhận an toàn**: Ghi nhớ tách biệt theo từng tài khoản; mọi thao tác tạo công việc/thông báo đều tạo **bản nháp** chờ bạn xác nhận trước khi lưu. Tra cứu Internet: **${webEnabled ? 'Đang bật' : 'Đang tắt'}**.\n\n` +
      `Bạn muốn tôi kiểm tra bảng chấm công, xung đột lịch trực, số ca, thiết bị hay soạn bản nháp công việc gì hôm nay?`,
    dataSourcesUsed: [
      'Dữ liệu trực tiếp toàn ứng dụng (RBAC)',
      ...(webEnabled ? ['Tra cứu Internet (Google Search)'] : [])
    ],
    suggestedFollowUps: [
      'Tổng hợp số ngày phép của tôi trên bảng chấm công năm nay?',
      'Kiểm tra xem có xung đột nào giữa lịch trực và đơn nghỉ phép không?',
      'Xếp hạng số ngày phép đã nghỉ và còn lại theo từng bộ phận?'
    ]
  };
};

const MEMORY_CATEGORY_META: Record<
  IsolatedMemoryItem['category'],
  { label: string; badgeCls: string }
> = {
  rule: {
    label: 'Quy ước',
    badgeCls: 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/60 dark:text-indigo-300 dark:border-indigo-800'
  },
  fact: {
    label: 'Kiến thức',
    badgeCls: 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/60 dark:text-blue-300 dark:border-blue-800'
  },
  preference: {
    label: 'Sở thích cá nhân',
    badgeCls: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800'
  },
  correction: {
    label: 'Hiệu chỉnh AI',
    badgeCls: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800'
  }
};

const FEEDBACK_OPTIONS: Array<{
  rating: AiFeedbackRating;
  label: string;
  activeCls: string;
}> = [
  {
    rating: 'accurate',
    label: 'Chính xác',
    activeCls: 'bg-emerald-100 border-emerald-300 text-emerald-800 dark:bg-emerald-950 dark:border-emerald-700 dark:text-emerald-200'
  },
  {
    rating: 'incomplete',
    label: 'Chưa đầy đủ',
    activeCls: 'bg-amber-100 border-amber-300 text-amber-800 dark:bg-amber-950 dark:border-amber-700 dark:text-amber-200'
  },
  {
    rating: 'inaccurate',
    label: 'Chưa chính xác',
    activeCls: 'bg-rose-100 border-rose-300 text-rose-800 dark:bg-rose-950 dark:border-rose-700 dark:text-rose-200'
  },
  {
    rating: 'irrelevant',
    label: 'Không liên quan',
    activeCls: 'bg-slate-200 border-slate-400 text-slate-900 dark:bg-slate-700 dark:border-slate-500 dark:text-white'
  }
];

function formatAssistantSourceLabel(modelUsed?: string): string {
  if (!modelUsed) return '';
  if (modelUsed === 'live-data-engine') return 'Tổng hợp dữ liệu trực tiếp';
  if (modelUsed === 'gemini-4-hydrogen') return 'Gemini 4';
  if (modelUsed === 'gemini-3.1-flash-lite') return 'Gemini Flash Lite';
  return modelUsed;
}

function sanitizeWarningNotice(raw?: string): string {
  if (!raw) return '';
  if (raw.includes('"code":503') || raw.includes('UNAVAILABLE') || raw.includes('high demand')) {
    return 'Máy chủ AI đám mây đang cao điểm quá tải tạm thời (503). Hệ thống đã tự động tổng hợp trực tiếp từ dữ liệu thực tế của khoa.';
  }
  const stripped = raw.replace(/\{[\s\S]*\}/g, '').trim();
  return stripped || 'Hệ thống đang tổng hợp trực tiếp từ dữ liệu thực tế của khoa.';
}

function nowFormattedDateTime(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

export const SmartAssistantTab: React.FC<SmartAssistantTabProps> = ({
  onShowToast,
  onNavigateModule
}) => {
  const [liveSnapshot, setLiveSnapshot] = useState<LiveHospitalContextSnapshot>(() =>
    buildLiveHospitalContext()
  );
  const [memories, setMemories] = useState<IsolatedMemoryItem[]>([]);
  const [memoriesLoading, setMemoriesLoading] = useState(false);
  const [preferences, setPreferences] = useState<UserAiPreferences>(() => ({
    ...DEFAULT_PREFERENCES,
    userId: storageService.getCurrentUser().id
  }));
  const [draftPrefs, setDraftPrefs] = useState<UserAiPreferences>(() => ({
    ...DEFAULT_PREFERENCES,
    userId: storageService.getCurrentUser().id
  }));
  const [savingPrefs, setSavingPrefs] = useState(false);

  const [webSearchEnabled, setWebSearchEnabled] = useState<boolean>(
    () => storageService.getSettings().aiWebSearchEnabled !== false
  );
  const [messages, setMessages] = useState<SmartAssistantMessage[]>(() => [
    buildWelcomeMessage(
      buildLiveHospitalContext(),
      0,
      storageService.getSettings().aiWebSearchEnabled !== false,
      DEFAULT_PREFERENCES.assistantName
    )
  ]);
  const [inputQuery, setInputQuery] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [telegramStatus, setTelegramStatus] = useState<TelegramBotStatus | null>(null);

  // Panels
  const [showMemoryPanel, setShowMemoryPanel] = useState(false);
  const [showPrefsPanel, setShowPrefsPanel] = useState(false);
  const [showAnalyticsPanel, setShowAnalyticsPanel] = useState(false);

  // Memory CRUD state
  const [newMemoryText, setNewMemoryText] = useState('');
  const [newMemoryCategory, setNewMemoryCategory] = useState<IsolatedMemoryItem['category']>('rule');
  const [newMemoryScope, setNewMemoryScope] = useState<IsolatedMemoryItem['scope']>('personal');
  const [memorySearch, setMemorySearch] = useState('');
  const [memoryCategoryFilter, setMemoryCategoryFilter] = useState<'all' | IsolatedMemoryItem['category']>('all');
  const [editingMemoryId, setEditingMemoryId] = useState<string | null>(null);
  const [editingMemoryText, setEditingMemoryText] = useState('');
  const [editingMemoryCategory, setEditingMemoryCategory] = useState<IsolatedMemoryItem['category']>('rule');

  // Proactive insights state
  const [insights, setInsights] = useState<ProactiveOperationalInsight[]>([]);
  const [insightsUpdatedAt, setInsightsUpdatedAt] = useState<string>('');
  const [dismissedInsightIds, setDismissedInsightIds] = useState<Record<string, boolean>>({});
  const [insightsCollapsed, setInsightsCollapsed] = useState(false);

  // Feedback analytics state
  const [feedbackAnalytics, setFeedbackAnalytics] = useState<AiFeedbackAnalytics | null>(null);
  const [loadingAnalytics, setLoadingAnalytics] = useState(false);

  // Inline feedback / correction per message
  const [teachingMsgId, setTeachingMsgId] = useState<string | null>(null);
  const [teachingRating, setTeachingRating] = useState<AiFeedbackRating>('inaccurate');
  const [correctionText, setCorrectionText] = useState('');
  const [submittingFeedback, setSubmittingFeedback] = useState(false);

  // Editable state for PendingActionDraft cards keyed by draft.id
  const [draftEdits, setDraftEdits] = useState<Record<string, Record<string, any>>>({});
  const [processingDraftId, setProcessingDraftId] = useState<string | null>(null);

  // Linked staff identity for generic/Admin accounts
  const [currentUser, setCurrentUser] = useState<AppUser>(() => storageService.getCurrentUser());
  const [staffList, setStaffList] = useState<StaffProfile[]>(() => storageService.getStaffProfiles());

  const messagesEndRef = useRef<HTMLDivElement>(null);

  const isAdmin = currentUser.role === 'Admin' || currentUser.id === 'USR-ADMIN';

  const activeStaffList = useMemo(
    () =>
      [...staffList]
        .filter((s) => s.status !== 'Inactive')
        .sort((a, b) => a.fullName.localeCompare(b.fullName, 'vi')),
    [staffList]
  );

  const linkedStaff = useMemo(
    () =>
      currentUser.linkedStaffUserId
        ? staffList.find((s) => s.userId === currentUser.linkedStaffUserId)
        : undefined,
    [staffList, currentUser.linkedStaffUserId]
  );

  const autoNamedStaff = useMemo(
    () =>
      staffList.find(
        (s) =>
          s.userId === currentUser.id ||
          s.fullName.trim().toLowerCase() === (currentUser.name || '').trim().toLowerCase()
      ),
    [staffList, currentUser.id, currentUser.name]
  );

  const showIdentitySelector =
    isAdmin || Boolean(currentUser.linkedStaffUserId) || !autoNamedStaff;

  const filteredMemories = useMemo(() => {
    const q = memorySearch.trim().toLowerCase();
    return memories.filter((m) => {
      if (memoryCategoryFilter !== 'all' && m.category !== memoryCategoryFilter) return false;
      if (q && !m.content.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [memories, memorySearch, memoryCategoryFilter]);

  const visibleInsights = useMemo(
    () => insights.filter((i) => !dismissedInsightIds[i.id]),
    [insights, dismissedInsightIds]
  );

  const loadMemories = async () => {
    setMemoriesLoading(true);
    try {
      const list = await aiService.getUserMemories();
      setMemories(list);
    } catch {
      setMemories([]);
    } finally {
      setMemoriesLoading(false);
    }
  };

  const loadPreferences = async () => {
    const loaded = await aiService.getUserPreferences();
    if (loaded) {
      setPreferences(loaded);
      setDraftPrefs(loaded);
      return loaded;
    }
    return null;
  };

  const loadProactiveInsights = async () => {
    const res = await aiService.getProactiveInsights();
    if (!res || res.disabledByUser) {
      setInsights([]);
      return;
    }
    setInsights(Array.isArray(res.insights) ? res.insights : []);
    setInsightsUpdatedAt(res.generatedAtVN || '');
  };

  const loadFeedbackAnalytics = async () => {
    setLoadingAnalytics(true);
    try {
      const data = await aiService.getFeedbackAnalytics();
      setFeedbackAnalytics(data);
    } finally {
      setLoadingAnalytics(false);
    }
  };

  const refreshContextAndTelegram = async (showNotice = false) => {
    setIsSyncing(true);
    try {
      setCurrentUser(storageService.getCurrentUser());
      setStaffList(storageService.getStaffProfiles());
      const nextCtx = buildLiveHospitalContext();
      setLiveSnapshot(nextCtx);
      setWebSearchEnabled(storageService.getSettings().aiWebSearchEnabled !== false);
      await aiService.syncContextNow();
      const [tg] = await Promise.all([
        aiService.getTelegramBotStatus(),
        loadMemories(),
        loadPreferences(),
        loadProactiveInsights()
      ]);
      setTelegramStatus(tg);
      if (showNotice && onShowToast) {
        onShowToast(
          'Đã đồng bộ dữ liệu Trợ lý Ảo',
          `Đã cập nhật ${nextCtx.caseReports.monthlyTotals.length} tháng báo cáo, ${nextCtx.equipment.totalCount} thiết bị, bộ nhớ cá nhân & cảnh báo chủ động.`,
          'success'
        );
      }
    } finally {
      setIsSyncing(false);
    }
  };

  useEffect(() => {
    void refreshContextAndTelegram(false);
    const unsub = storageService.subscribe(() => {
      setCurrentUser(storageService.getCurrentUser());
      setStaffList(storageService.getStaffProfiles());
      setLiveSnapshot(buildLiveHospitalContext());
      setWebSearchEnabled(storageService.getSettings().aiWebSearchEnabled !== false);
    });
    const onArchiveUpdated = () => {
      setLiveSnapshot(buildLiveHospitalContext());
    };
    window.addEventListener(REPORT_ARCHIVE_UPDATED_EVENT, onArchiveUpdated);
    return () => {
      unsub();
      window.removeEventListener(REPORT_ARCHIVE_UPDATED_EVENT, onArchiveUpdated);
    };
  }, []);

  // Reload isolated user data whenever active user changes
  useEffect(() => {
    void loadMemories();
    void loadPreferences();
    void loadProactiveInsights();
  }, [currentUser.id]);

  const handleChangeLinkedStaff = async (nextStaffUserId: string) => {
    const latestUsers = storageService.getUsers();
    const baseUser = latestUsers.find((u) => u.id === currentUser.id) || currentUser;
    const nextVal = nextStaffUserId.trim() || undefined;
    const updatedUser: AppUser = {
      ...baseUser,
      linkedStaffUserId: nextVal
    };
    storageService.saveUser(updatedUser);
    const updatedCurrent = storageService.getCurrentUser();
    setCurrentUser(updatedCurrent);
    setLiveSnapshot(buildLiveHospitalContext());
    if (postgresSyncService.isActiveBackend()) {
      await postgresSyncService.flushPendingSync().catch(() => {});
    }
    await aiService.syncContextNow();
    void loadProactiveInsights();
    const chosen = staffList.find((s) => s.userId === nextVal);
    onShowToast?.(
      chosen ? 'Đã liên kết danh tính cá nhân' : 'Đã gỡ liên kết danh tính',
      chosen
        ? `Khi bạn hỏi "của tôi" bằng tài khoản ${baseUser.name}, Trợ lý sẽ hiểu bạn là ${chosen.fullName}.`
        : 'Hệ thống trở về chế độ nhận diện tự động theo tên tài khoản.',
      'success'
    );
  };

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isLoading]);

  const handleToggleWebSearch = async () => {
    const nextVal = !webSearchEnabled;
    const settings = storageService.getSettings();
    storageService.saveSettings({
      ...settings,
      aiWebSearchEnabled: nextVal
    });
    setWebSearchEnabled(nextVal);
    await aiService.syncContextNow();
    onShowToast?.(
      nextVal ? 'Đã bật tra cứu Internet' : 'Đã chuyển sang chỉ dùng dữ liệu nội bộ',
      nextVal
        ? 'Trợ lý AI sẽ tự động kết hợp Google Search khi cần trả lời kiến thức y khoa mới hoặc câu hỏi mở.'
        : 'Trợ lý AI chỉ sử dụng dữ liệu nội bộ ứng dụng và kho SOP sẵn có.',
      'info'
    );
  };

  // --- Memory CRUD (Strictly User-Isolated) ---
  const handleAddMemoryManual = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newMemoryText.trim();
    if (!clean) return;
    try {
      const added = await aiService.addUserMemory({
        content: clean,
        category: newMemoryCategory,
        scope: newMemoryScope === 'department_rule' && isAdmin ? 'department_rule' : 'personal'
      });
      setMemories((prev) => [added, ...prev.filter((m) => m.id !== added.id)]);
      setNewMemoryText('');
      onShowToast?.(
        added.scope === 'department_rule' ? 'Đã lưu quy ước toàn khoa' : 'Đã lưu ghi nhớ cá nhân',
        added.content,
        'success'
      );
    } catch (err: any) {
      onShowToast?.('Không thể lưu ghi nhớ', err?.message || 'Nội dung không hợp lệ hoặc vi phạm bảo mật.', 'error');
    }
  };

  const handleSaveEditMemory = async (memId: string) => {
    const clean = editingMemoryText.trim();
    if (!clean) return;
    try {
      const updated = await aiService.updateUserMemory(memId, {
        content: clean,
        category: editingMemoryCategory
      });
      setMemories((prev) => prev.map((m) => (m.id === memId ? updated : m)));
      setEditingMemoryId(null);
      setEditingMemoryText('');
      onShowToast?.('Đã cập nhật ghi nhớ', 'Nội dung ghi nhớ đã được lưu an toàn.', 'success');
    } catch (err: any) {
      onShowToast?.('Không thể cập nhật', err?.message || 'Bạn không có quyền sửa mục này.', 'error');
    }
  };

  const handleDeleteMemory = async (id: string) => {
    try {
      await aiService.deleteUserMemory(id);
      setMemories((prev) => prev.filter((m) => m.id !== id));
      onShowToast?.('Đã xóa ghi nhớ', 'Đã cập nhật bộ nhớ cá nhân của bạn.', 'info');
    } catch (err: any) {
      onShowToast?.('Không thể xóa', err?.message || 'Bạn không có quyền xóa mục này.', 'error');
    }
  };

  // --- Personalization Preferences ---
  const handleSavePreferences = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingPrefs(true);
    try {
      const saved = await aiService.saveUserPreferences({
        assistantName: draftPrefs.assistantName,
        communicationStyle: draftPrefs.communicationStyle,
        detailLevel: draftPrefs.detailLevel,
        dateFormat: draftPrefs.dateFormat,
        numberFormat: draftPrefs.numberFormat,
        proactiveAlertsEnabled: draftPrefs.proactiveAlertsEnabled,
        customInstructions: draftPrefs.customInstructions
      });
      setPreferences(saved);
      setDraftPrefs(saved);
      setShowPrefsPanel(false);
      if (saved.proactiveAlertsEnabled) {
        void loadProactiveInsights();
      } else {
        setInsights([]);
      }
      onShowToast?.(
        'Đã lưu cá nhân hóa trợ lý',
        `Phong cách và tên "${saved.assistantName}" đã được áp dụng riêng cho tài khoản của bạn.`,
        'success'
      );
    } catch (err: any) {
      onShowToast?.('Lỗi lưu tùy chỉnh', err?.message || 'Không thể lưu tùy chỉnh trợ lý.', 'error');
    } finally {
      setSavingPrefs(false);
    }
  };

  // --- 4-State Verified Feedback ---
  const handleQuickFeedback = async (msg: SmartAssistantMessage, rating: AiFeedbackRating) => {
    if (rating === 'accurate') {
      try {
        const msgIdx = messages.findIndex((m) => m.id === msg.id);
        const prevUserQ = msgIdx > 0 && messages[msgIdx - 1].sender === 'user' ? messages[msgIdx - 1].content : undefined;
        const result = await aiService.submitFeedback({
          messageId: msg.id,
          question: prevUserQ,
          answerExcerpt: msg.content.slice(0, 350),
          rating: 'accurate'
        });
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msg.id
              ? {
                  ...m,
                  feedback: 'up',
                  feedbackRating: 'accurate',
                  feedbackVerificationNote: result.feedback.verificationNote
                }
              : m
          )
        );
        if (showAnalyticsPanel) void loadFeedbackAnalytics();
        onShowToast?.('Cảm ơn phản hồi', 'Đã ghi nhận câu trả lời chính xác.', 'success');
      } catch (err: any) {
        onShowToast?.('Lỗi gửi phản hồi', err?.message || 'Vui lòng thử lại.', 'error');
      }
      return;
    }
    setTeachingMsgId((prev) => (prev === msg.id && teachingRating === rating ? null : msg.id));
    setTeachingRating(rating);
    setCorrectionText('');
  };

  const handleSubmitDetailedFeedback = async (msg: SmartAssistantMessage) => {
    setSubmittingFeedback(true);
    try {
      const msgIdx = messages.findIndex((m) => m.id === msg.id);
      const prevUserQ = msgIdx > 0 && messages[msgIdx - 1].sender === 'user' ? messages[msgIdx - 1].content : undefined;
      const clean = correctionText.trim();
      const result = await aiService.submitFeedback({
        messageId: msg.id,
        question: prevUserQ,
        answerExcerpt: msg.content.slice(0, 350),
        rating: teachingRating,
        comment: clean || undefined,
        correctionText: clean || undefined
      });
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msg.id
            ? {
                ...m,
                feedback: teachingRating === 'accurate' ? 'up' : 'down',
                feedbackRating: teachingRating,
                feedbackVerificationNote: result.feedback.verificationNote,
                newlyLearnedNote: result.memoryAdded?.content || m.newlyLearnedNote
              }
            : m
        )
      );
      if (result.memoryAdded) {
        setMemories((prev) => [result.memoryAdded!, ...prev.filter((m) => m.id !== result.memoryAdded!.id)]);
      }
      setTeachingMsgId(null);
      setCorrectionText('');
      if (showAnalyticsPanel) void loadFeedbackAnalytics();
      onShowToast?.(
        result.feedback.verificationStatus === 'mismatch_flagged'
          ? 'Đã gắn cờ sai lệch để đối soát'
          : result.feedback.verificationStatus === 'rejected_policy'
          ? 'Đã chặn nội dung không hợp lệ'
          : 'Đã ghi nhận phản hồi',
        result.feedback.verificationNote,
        result.feedback.verificationStatus === 'rejected_policy'
          ? 'warning'
          : result.feedback.verificationStatus === 'mismatch_flagged'
          ? 'warning'
          : 'success'
      );
    } catch (err: any) {
      onShowToast?.('Lỗi gửi góp ý', err?.message || 'Không thể gửi đánh giá.', 'error');
    } finally {
      setSubmittingFeedback(false);
    }
  };

  // --- Confirmation-Gated Action Draft Handlers ---
  const getDraftField = (draft: PendingActionDraft, key: string) => {
    const edited = draftEdits[draft.id];
    if (edited && key in edited) return edited[key];
    return draft.payload?.[key] ?? '';
  };

  const setDraftField = (draftId: string, key: string, value: any) => {
    setDraftEdits((prev) => ({
      ...prev,
      [draftId]: {
        ...(prev[draftId] || {}),
        [key]: value
      }
    }));
  };

  const updateDraftStatusInMessages = (msgId: string, draftId: string, status: PendingActionDraft['status']) => {
    setMessages((prev) =>
      prev.map((m) =>
        m.id === msgId && Array.isArray(m.pendingActions)
          ? {
              ...m,
              pendingActions: m.pendingActions.map((d) => (d.id === draftId ? { ...d, status } : d))
            }
          : m
      )
    );
  };

  const handleConfirmDraft = async (msgId: string, draft: PendingActionDraft) => {
    setProcessingDraftId(draft.id);
    try {
      const mergedPayload = {
        ...draft.payload,
        ...(draftEdits[draft.id] || {})
      };
      const verified = await aiService.confirmActionDraft({
        draftType: draft.draftType,
        payload: mergedPayload
      });

      if (draft.draftType === 'create_task') {
        const sp = verified.sanitizedPayload;
        const assigneeName = String(sp.assignee || currentUser.name || 'Chưa phân công').trim();
        const matchedStaff = staffList.find(
          (s) => s.fullName.trim().toLowerCase() === assigneeName.toLowerCase()
        );
        const nowStr = nowFormattedDateTime();
        const newTask: TaskItem = {
          id: `TSK-AI-${Date.now().toString().slice(-6)}`,
          title: String(sp.title || draft.title),
          description: String(sp.description || ''),
          dueDate: String(sp.dueDate || new Date().toISOString().slice(0, 10)),
          createdDate: nowStr,
          updatedDate: nowStr,
          creator: currentUser.name || 'Hệ thống',
          creatorId: currentUser.id,
          assignee: matchedStaff?.fullName || assigneeName,
          assigneeId: matchedStaff?.userId,
          assigneeEmail: matchedStaff?.email || '',
          telegramChatId: matchedStaff?.telegramChatId || '',
          taskType: (sp.taskType || 'Hành chính') as TaskType,
          priority: (['Thấp', 'Trung bình', 'Cao', 'Khẩn cấp'].includes(sp.priority)
            ? sp.priority
            : 'Trung bình') as TaskPriority,
          status: 'Chờ xử lý',
          level: matchedStaff?.departmentSection || currentUser.department || 'Khoa Cận Lâm Sàng',
          recurrence: 'Không',
          recurrenceCount: 1,
          notes: 'Tạo từ bản nháp Trợ lý AI sau khi người dùng xác nhận.',
          attachments: []
        };
        storageService.saveTask(newTask);
        if (postgresSyncService.isActiveBackend()) {
          void postgresSyncService.flushPendingSync().catch(() => {});
        }
        updateDraftStatusInMessages(msgId, draft.id, 'confirmed');
        onShowToast?.('Đã tạo công việc mới', `"${newTask.title}" (hạn ${newTask.dueDate}).`, 'success');
      } else if (draft.draftType === 'create_announcement') {
        const sp = verified.sanitizedPayload;
        const validCats: AnnouncementCategory[] = [
          'Toàn khoa',
          'Nhóm',
          'Thông báo khẩn',
          'Lịch họp',
          'Đổi lịch trực',
          'Công việc'
        ];
        const category: AnnouncementCategory = validCats.includes(sp.category as AnnouncementCategory)
          ? (sp.category as AnnouncementCategory)
          : sp.isUrgent
          ? 'Thông báo khẩn'
          : 'Toàn khoa';
        const announcement: DepartmentAnnouncement = {
          id: `ANN-AI-${Date.now().toString().slice(-6)}`,
          title: String(sp.title || draft.title),
          content: String(sp.content || ''),
          category,
          senderId: currentUser.id,
          senderName: currentUser.name || 'Quản lý',
          senderRole: currentUser.role,
          createdAt: nowFormattedDateTime(),
          isUrgent: Boolean(sp.isUrgent)
        };
        storageService.saveAnnouncement(announcement);
        if (postgresSyncService.isActiveBackend()) {
          void postgresSyncService.flushPendingSync().catch(() => {});
        }
        updateDraftStatusInMessages(msgId, draft.id, 'confirmed');
        onShowToast?.('Đã phát hành thông báo', `"${announcement.title}".`, 'success');
      }
      setLiveSnapshot(buildLiveHospitalContext());
    } catch (err: any) {
      onShowToast?.('Không thể xác nhận bản nháp', err?.message || 'Vui lòng kiểm tra dữ liệu và quyền hạn.', 'error');
    } finally {
      setProcessingDraftId(null);
    }
  };

  const quickPrompts = [
    {
      label: 'Phép năm & Chấm công của tôi',
      query: 'Tổng hợp số ngày phép đã nghỉ của tôi trên bảng chấm công chính thức và đối chiếu với lịch đăng ký nghỉ?'
    },
    {
      label: 'Xung đột lịch trực & nghỉ phép',
      query: 'Kiểm tra có nhân sự nào vừa có đơn nghỉ phép vừa có lịch trực trùng ngày không?'
    },
    {
      label: 'Xếp hạng phép năm bộ phận',
      query: 'Xếp hạng tổng số ngày phép đã nghỉ và còn lại theo từng bộ phận năm nay?'
    },
    {
      label: 'Số ca gần nhất & Tổng kết tháng',
      query: 'Tổng hợp chi tiết số ca ngày gần nhất và lũy kế các tháng năm nay theo từng bộ phận?'
    },
    {
      label: 'Cảnh báo máy móc & Hiệu chuẩn',
      query: 'Danh sách thiết bị đang gặp sự cố hoặc sắp đến hạn bảo trì, kiểm chuẩn, kiểm xạ?'
    },
    {
      label: 'Soạn nháp công việc kiểm tra',
      query: 'Tạo giúp tôi bản nháp công việc kiểm tra IQC/EQC buổi sáng ngày mai mức ưu tiên Cao'
    }
  ];

  const handleSend = async (customText?: string) => {
    const query = (customText ?? inputQuery).trim();
    if (!query || isLoading) return;

    const userMsg: SmartAssistantMessage = {
      id: `usr-${Date.now()}`,
      sender: 'user',
      timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
      content: query
    };

    setMessages((prev) => [...prev, userMsg]);
    if (!customText) setInputQuery('');
    setIsLoading(true);

    try {
      const reply = await aiService.askSmartAssistant(query, messages, {
        useWebSearch: webSearchEnabled
      });
      setMessages((prev) => [...prev, reply]);
      setLiveSnapshot(buildLiveHospitalContext());
      if (reply.newlyLearnedNote) {
        void loadMemories();
      }
    } catch (err: any) {
      const errText = err?.message || 'Không thể kết nối máy chủ AI.';
      setMessages((prev) => [
        ...prev,
        {
          id: `err-${Date.now()}`,
          sender: 'assistant',
          timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
          content: `Rất tiếc, đã xảy ra sự cố khi xử lý câu hỏi: ${errText}`,
          aiWarning: errText
        }
      ]);
      if (onShowToast) {
        onShowToast('Lỗi Trợ lý Ảo AI', errText, 'error');
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleCopy = (id: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    if (onShowToast) onShowToast('Đã sao chép', 'Nội dung trả lời đã lưu vào bộ nhớ tạm', 'info');
    setTimeout(() => setCopiedId(null), 2000);
  };

  const handleResetChat = () => {
    const fresh = buildLiveHospitalContext();
    setLiveSnapshot(fresh);
    setMessages([
      buildWelcomeMessage(fresh, memories.length, webSearchEnabled, preferences.assistantName)
    ]);
  };

  const handleOpenAnalytics = () => {
    const next = !showAnalyticsPanel;
    setShowAnalyticsPanel(next);
    if (next) void loadFeedbackAnalytics();
  };

  const metricToneClasses: Record<string, string> = {
    blue: 'bg-blue-50 dark:bg-blue-950/50 border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-200',
    emerald: 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200',
    amber: 'bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200',
    rose: 'bg-rose-50 dark:bg-rose-950/50 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200',
    indigo: 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-200 dark:border-indigo-800 text-indigo-800 dark:text-indigo-200',
    slate: 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200'
  };

  const insightSeverityClasses: Record<ProactiveOperationalInsight['severity'], string> = {
    CRITICAL: 'border-rose-300 bg-rose-50/80 text-rose-900 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-100',
    WARNING: 'border-amber-300 bg-amber-50/80 text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100',
    INFO: 'border-blue-200 bg-blue-50/80 text-blue-900 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-100'
  };

  return (
    <div className="space-y-4">
      {/* Live Data, Personalization & AI Controls Header */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-[#DFE7F0] dark:border-slate-700 p-4 shadow-xs flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div className="flex items-start sm:items-center gap-3">
          <div className="w-10 h-10 rounded-lg bg-[#1976D2] text-white flex items-center justify-center shrink-0 shadow-xs">
            <Database className="w-5 h-5" />
          </div>
          <div className="space-y-0.5 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-bold text-[#263445] dark:text-white truncate">
                {preferences.assistantName || 'Trợ Lý Chuyên Môn CLS'}
              </h2>
              <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                · Đồng bộ trực tiếp
              </span>
            </div>
            <p className="text-xs text-[#718096] dark:text-slate-300 tabular-nums">
              {liveSnapshot.caseReports.monthlyTotals.length} tháng báo cáo ·{' '}
              {liveSnapshot.equipment.totalCount} thiết bị ({liveSnapshot.equipment.alertItems.length} cảnh báo) ·{' '}
              {liveSnapshot.rooms.roomsCount} phòng · {liveSnapshot.staff.totalCount} nhân sự ·{' '}
              {liveSnapshot.documents.totalCount} SOP/ISO
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleToggleWebSearch()}
            className={`px-3 py-1.5 rounded-lg border text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${
              webSearchEnabled
                ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
                : 'bg-[#F4F7FB] dark:bg-slate-800 border-[#DFE7F0] dark:border-slate-700 text-[#718096] dark:text-slate-300'
            }`}
            title="Bật/tắt tra cứu Internet qua Google Search"
          >
            <Globe className="w-3.5 h-3.5" />
            <span>Internet: {webSearchEnabled ? 'Bật' : 'Tắt'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setShowMemoryPanel((prev) => !prev);
              if (!showMemoryPanel) void loadMemories();
            }}
            className={`px-3 py-1.5 rounded-lg border text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${
              showMemoryPanel
                ? 'bg-[#1976D2] border-[#1976D2] text-white'
                : 'bg-[#EAF4FF] dark:bg-blue-950/60 border-[#1976D2]/30 dark:border-blue-800 text-[#155A9C] dark:text-blue-300 hover:bg-[#DCEEFF] dark:hover:bg-blue-900/50'
            }`}
          >
            <Brain className="w-3.5 h-3.5" />
            <span>Bộ nhớ ({memories.length})</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setDraftPrefs(preferences);
              setShowPrefsPanel((prev) => !prev);
            }}
            className={`px-3 py-1.5 rounded-lg border text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${
              showPrefsPanel
                ? 'bg-[#1976D2] border-[#1976D2] text-white'
                : 'bg-[#F4F7FB] dark:bg-slate-800 border-[#DFE7F0] dark:border-slate-700 text-[#263445] dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700'
            }`}
            title="Tùy chỉnh tên trợ lý, phong cách & định dạng trả lời"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>Cá nhân hóa</span>
          </button>

          <button
            type="button"
            onClick={handleOpenAnalytics}
            className={`px-3 py-1.5 rounded-lg border text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${
              showAnalyticsPanel
                ? 'bg-[#1976D2] border-[#1976D2] text-white'
                : 'bg-[#F4F7FB] dark:bg-slate-800 border-[#DFE7F0] dark:border-slate-700 text-[#263445] dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700'
            }`}
            title="Xem thống kê phản hồi và độ chính xác của trợ lý"
          >
            <BarChart3 className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Đánh giá</span>
          </button>

          {telegramStatus?.pollingActive &&
          !telegramStatus?.conflictDetected &&
          !telegramStatus?.pausedByUser ? (
            <button
              type="button"
              onClick={() => onNavigateModule?.('telegram')}
              className="px-3 py-1.5 rounded-lg bg-[#EAF4FF] dark:bg-blue-950/60 border border-[#1976D2]/30 dark:border-blue-800 text-xs font-semibold text-[#155A9C] dark:text-blue-200 flex items-center gap-1.5 cursor-pointer hover:bg-[#DCEEFF] dark:hover:bg-blue-900/50"
            >
              <MessageCircle className="w-3.5 h-3.5 text-[#1976D2]" />
              <span>
                @{telegramStatus.botUsername || 'Bot'} ({telegramStatus.totalAnswered})
              </span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onNavigateModule?.('telegram')}
              className={`px-3 py-1.5 rounded-lg border text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer ${
                telegramStatus?.conflictDetected
                  ? 'bg-rose-50 dark:bg-rose-950/60 border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/50'
                  : 'bg-[#F4F7FB] dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border-[#DFE7F0] dark:border-slate-700 text-[#263445] dark:text-slate-200'
              }`}
            >
              <Settings className="w-3.5 h-3.5" />
              <span>{telegramStatus?.conflictDetected ? 'Telegram (Lỗi 409)' : 'Telegram'}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void refreshContextAndTelegram(true)}
            disabled={isSyncing}
            className="px-3 py-1.5 rounded-lg bg-[#EAF4FF] dark:bg-blue-950/60 hover:bg-[#DCEEFF] dark:hover:bg-blue-900/60 border border-[#1976D2]/30 dark:border-blue-800 text-xs font-bold text-[#155A9C] dark:text-blue-300 flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
            <span>Đồng bộ</span>
          </button>

          <button
            type="button"
            onClick={handleResetChat}
            title="Làm mới cuộc hội thoại"
            className="p-1.5 rounded-lg bg-[#F4F7FB] dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-[#DFE7F0] dark:border-slate-700 text-[#718096] hover:text-[#263445] dark:hover:text-white transition-colors cursor-pointer"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Personal Identity Link Bar for Admin / Generic Accounts */}
      {showIdentitySelector && (
        <div className="bg-[#F4F7FB] dark:bg-slate-900/90 rounded-xl border border-[#DFE7F0] dark:border-slate-700 px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="flex items-center gap-2 min-w-0">
            <User className="w-4 h-4 text-[#1976D2] shrink-0" />
            <span className="text-xs font-bold text-[#263445] dark:text-slate-200 shrink-0">
              Danh tính cá nhân (&quot;của tôi&quot;):
            </span>
            <span className="text-xs text-[#718096] dark:text-slate-400 truncate">
              {linkedStaff
                ? `${linkedStaff.fullName} (${linkedStaff.title})`
                : `Tài khoản "${currentUser.name}" chưa gắn nhân sự`}
            </span>
          </div>
          <select
            aria-label="Chọn danh tính nhân sự liên kết cho câu hỏi cá nhân"
            value={currentUser.linkedStaffUserId || ''}
            onChange={(e) => void handleChangeLinkedStaff(e.target.value)}
            className="px-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold text-[#263445] dark:text-slate-100 outline-none focus:border-[#1976D2] min-w-[240px] cursor-pointer"
          >
            <option value="">-- Chưa liên kết (chọn tên của bạn) --</option>
            {activeStaffList.map((s) => (
              <option key={s.userId} value={s.userId}>
                {s.fullName} — {s.title}
                {s.room ? ` (${s.room})` : ''}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Collapsible Personalization Settings Panel */}
      {showPrefsPanel && (
        <form
          onSubmit={(e) => void handleSavePreferences(e)}
          className="bg-white dark:bg-slate-900 rounded-xl border border-[#1976D2]/30 dark:border-blue-800 p-4 shadow-sm space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <SlidersHorizontal className="w-4 h-4 text-[#1976D2]" />
              <div>
                <h3 className="text-xs sm:text-sm font-bold text-[#263445] dark:text-white">
                  Cá Nhân Hóa Trợ Lý AI (Tách biệt theo tài khoản)
                </h3>
                <p className="text-[11px] text-[#718096] dark:text-slate-400">
                  Mỗi người dùng có cấu hình phong cách, định dạng số/ngày và hướng dẫn riêng biệt.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowPrefsPanel(false)}
              className="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <label className="block space-y-1">
              <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300">Tên trợ lý</span>
              <input
                type="text"
                maxLength={60}
                value={draftPrefs.assistantName}
                onChange={(e) => setDraftPrefs((p) => ({ ...p, assistantName: e.target.value }))}
                className="w-full px-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs text-[#263445] dark:text-slate-100 outline-none focus:border-[#1976D2]"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300">Phong cách giao tiếp</span>
              <select
                value={draftPrefs.communicationStyle}
                onChange={(e) =>
                  setDraftPrefs((p) => ({
                    ...p,
                    communicationStyle: e.target.value as UserAiPreferences['communicationStyle']
                  }))
                }
                className="w-full px-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs text-[#263445] dark:text-slate-100 outline-none focus:border-[#1976D2]"
              >
                <option value="chuyen_nghiep">Chuyên nghiệp, chuẩn mực y tế</option>
                <option value="than_thien">Thân thiện, dễ hiểu</option>
                <option value="ngan_gon">Súc tích, trực diện</option>
              </select>
            </label>

            <label className="block space-y-1">
              <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300">Mức độ chi tiết</span>
              <select
                value={draftPrefs.detailLevel}
                onChange={(e) =>
                  setDraftPrefs((p) => ({
                    ...p,
                    detailLevel: e.target.value as UserAiPreferences['detailLevel']
                  }))
                }
                className="w-full px-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs text-[#263445] dark:text-slate-100 outline-none focus:border-[#1976D2]"
              >
                <option value="ngan_gon">Ngắn gọn (chỉ ý chính)</option>
                <option value="can_bang">Cân bằng</option>
                <option value="chi_tiet">Chi tiết kèm đối chiếu</option>
              </select>
            </label>

            <div className="grid grid-cols-2 gap-2">
              <label className="block space-y-1">
                <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300">Định dạng ngày</span>
                <select
                  value={draftPrefs.dateFormat}
                  onChange={(e) =>
                    setDraftPrefs((p) => ({
                      ...p,
                      dateFormat: e.target.value as UserAiPreferences['dateFormat']
                    }))
                  }
                  className="w-full px-2 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs text-[#263445] dark:text-slate-100 outline-none focus:border-[#1976D2]"
                >
                  <option value="dd/MM/yyyy">DD/MM/YYYY</option>
                  <option value="yyyy-MM-dd">YYYY-MM-DD</option>
                </select>
              </label>

              <label className="block space-y-1">
                <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300">Định dạng số</span>
                <select
                  value={draftPrefs.numberFormat}
                  onChange={(e) =>
                    setDraftPrefs((p) => ({
                      ...p,
                      numberFormat: e.target.value as UserAiPreferences['numberFormat']
                    }))
                  }
                  className="w-full px-2 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs text-[#263445] dark:text-slate-100 outline-none focus:border-[#1976D2]"
                >
                  <option value="vi-VN">1.234,5</option>
                  <option value="standard">1234.5</option>
                </select>
              </label>
            </div>
          </div>

          <label className="block space-y-1">
            <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300">
              Hướng dẫn riêng (tối đa 500 ký tự)
            </span>
            <textarea
              rows={2}
              maxLength={500}
              value={draftPrefs.customInstructions}
              onChange={(e) => setDraftPrefs((p) => ({ ...p, customInstructions: e.target.value }))}
              placeholder="Ví dụ: Luôn trình bày số liệu dưới dạng bảng khi có từ 3 mục trở lên; ưu tiên nhấn mạnh cảnh báo quá hạn..."
              className="w-full px-3 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs text-[#263445] dark:text-slate-100 outline-none focus:border-[#1976D2]"
            />
          </label>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <label className="inline-flex items-center gap-2 text-xs font-semibold text-[#263445] dark:text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={draftPrefs.proactiveAlertsEnabled}
                onChange={(e) => setDraftPrefs((p) => ({ ...p, proactiveAlertsEnabled: e.target.checked }))}
                className="rounded border-slate-300 text-[#1976D2] focus:ring-[#1976D2]"
              />
              <span>Hiển thị gợi ý & cảnh báo vận hành chủ động phía trên khung chat</span>
            </label>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowPrefsPanel(false)}
                className="px-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 text-xs font-semibold text-[#718096] dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={savingPrefs}
                className="px-3.5 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
              >
                {savingPrefs ? 'Đang lưu...' : 'Lưu cá nhân hóa'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Collapsible Isolated AI Memory Manager */}
      {showMemoryPanel && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-indigo-200 dark:border-indigo-800 p-4 shadow-sm space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Brain className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <div>
                <h3 className="text-xs sm:text-sm font-bold text-[#263445] dark:text-white flex items-center gap-1.5">
                  <span>Bộ Nhớ Cá Nhân Cô Lập ({memories.length})</span>
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                </h3>
                <p className="text-[11px] text-[#718096] dark:text-slate-400">
                  Mục &quot;Cá nhân&quot; chỉ hiển thị cho tài khoản của bạn trên cả Web & Telegram (không chia sẻ chéo người dùng).
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowMemoryPanel(false)}
              className="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <form onSubmit={(e) => void handleAddMemoryManual(e)} className="flex flex-col sm:flex-row gap-2">
            <select
              value={newMemoryCategory}
              onChange={(e) => setNewMemoryCategory(e.target.value as IsolatedMemoryItem['category'])}
              className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200"
            >
              <option value="rule">Quy ước vận hành</option>
              <option value="fact">Kiến thức chuyên môn</option>
              <option value="preference">Sở thích cá nhân</option>
              <option value="correction">Hiệu chỉnh AI</option>
            </select>
            {isAdmin && (
              <select
                value={newMemoryScope}
                onChange={(e) => setNewMemoryScope(e.target.value as IsolatedMemoryItem['scope'])}
                className="px-3 py-2 rounded-lg border border-indigo-300 dark:border-indigo-700 bg-indigo-50/70 dark:bg-indigo-950/60 text-xs font-semibold text-indigo-800 dark:text-indigo-200"
                title="Chỉ Quản trị viên mới tạo được quy ước chung toàn khoa"
              >
                <option value="personal">Phạm vi: Cá nhân</option>
                <option value="department_rule">Phạm vi: Quy ước toàn khoa</option>
              </select>
            )}
            <input
              type="text"
              value={newMemoryText}
              onChange={(e) => setNewMemoryText(e.target.value)}
              placeholder="VD: Khi tổng hợp báo cáo phép năm luôn sắp xếp giảm dần theo ngày còn lại..."
              className="flex-1 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-slate-800 dark:text-slate-100 outline-none focus:border-indigo-500"
            />
            <button
              type="submit"
              disabled={!newMemoryText.trim()}
              className="px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Lưu ghi nhớ</span>
            </button>
          </form>

          <div className="flex flex-col sm:flex-row gap-2">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={memorySearch}
                onChange={(e) => setMemorySearch(e.target.value)}
                placeholder="Tìm kiếm trong bộ nhớ..."
                className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs text-[#263445] dark:text-slate-100 outline-none focus:border-indigo-500"
              />
            </div>
            <select
              value={memoryCategoryFilter}
              onChange={(e) => setMemoryCategoryFilter(e.target.value as any)}
              className="px-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200"
            >
              <option value="all">Tất cả phân loại</option>
              <option value="rule">Quy ước</option>
              <option value="fact">Kiến thức</option>
              <option value="preference">Sở thích</option>
              <option value="correction">Hiệu chỉnh</option>
            </select>
          </div>

          {memoriesLoading ? (
            <div className="p-3 text-xs text-slate-500 flex items-center gap-2">
              <RefreshCw className="w-3.5 h-3.5 animate-spin" /> Đang tải bộ nhớ cá nhân...
            </div>
          ) : filteredMemories.length === 0 ? (
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/60 text-xs text-slate-500 dark:text-slate-400">
              {memories.length === 0
                ? 'Chưa có ghi nhớ nào cho tài khoản này. Bạn có thể thêm ở ô trên hoặc góp ý dưới câu trả lời.'
                : 'Không có ghi nhớ nào khớp từ khóa tìm kiếm.'}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2 max-h-60 overflow-y-auto pr-1">
              {filteredMemories.map((mem) => {
                const meta = MEMORY_CATEGORY_META[mem.category] || MEMORY_CATEGORY_META.fact;
                const isEditing = editingMemoryId === mem.id;
                const canModify = mem.userId === currentUser.id || (mem.scope === 'department_rule' && isAdmin);
                return (
                  <div
                    key={mem.id}
                    className="p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/50 space-y-1.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={`px-2 py-0.5 rounded border text-[10px] font-bold ${meta.badgeCls}`}>
                          {meta.label}
                        </span>
                        <span className="text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                          {mem.scope === 'department_rule' ? 'Quy ước khoa' : 'Cá nhân'}
                        </span>
                      </div>
                      {canModify && !isEditing && (
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingMemoryId(mem.id);
                              setEditingMemoryText(mem.content);
                              setEditingMemoryCategory(mem.category);
                            }}
                            className="p-1 text-slate-400 hover:text-indigo-600 rounded cursor-pointer"
                            title="Sửa ghi nhớ"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteMemory(mem.id)}
                            className="p-1 text-slate-400 hover:text-rose-600 rounded cursor-pointer"
                            title="Xóa ghi nhớ"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </div>

                    {isEditing ? (
                      <div className="space-y-1.5">
                        <select
                          value={editingMemoryCategory}
                          onChange={(e) =>
                            setEditingMemoryCategory(e.target.value as IsolatedMemoryItem['category'])
                          }
                          className="w-full px-2 py-1 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-[11px]"
                        >
                          <option value="rule">Quy ước</option>
                          <option value="fact">Kiến thức</option>
                          <option value="preference">Sở thích</option>
                          <option value="correction">Hiệu chỉnh</option>
                        </select>
                        <input
                          type="text"
                          value={editingMemoryText}
                          onChange={(e) => setEditingMemoryText(e.target.value)}
                          className="w-full px-2 py-1 rounded border border-indigo-400 bg-white dark:bg-slate-900 text-xs text-slate-800 dark:text-slate-100 outline-none"
                        />
                        <div className="flex items-center gap-1.5 justify-end">
                          <button
                            type="button"
                            onClick={() => setEditingMemoryId(null)}
                            className="px-2 py-1 rounded bg-slate-200 dark:bg-slate-700 text-[11px] font-semibold cursor-pointer"
                          >
                            Hủy
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleSaveEditMemory(mem.id)}
                            className="px-2.5 py-1 rounded bg-indigo-600 text-white text-[11px] font-bold cursor-pointer"
                          >
                            Lưu
                          </button>
                        </div>
                      </div>
                    ) : (
                      <p className="text-xs text-slate-700 dark:text-slate-200 leading-snug">{mem.content}</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Collapsible Feedback Analytics Panel */}
      {showAnalyticsPanel && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-[#DFE7F0] dark:border-slate-700 p-4 shadow-sm space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BarChart3 className="w-4 h-4 text-[#1976D2]" />
              <h3 className="text-xs sm:text-sm font-bold text-[#263445] dark:text-white">
                Phân Tích Phản Hồi & Độ Chính Xác {isAdmin ? '(Toàn khoa)' : '(Cá nhân)'}
              </h3>
            </div>
            <button
              type="button"
              onClick={() => setShowAnalyticsPanel(false)}
              className="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {loadingAnalytics || !feedbackAnalytics ? (
            <div className="text-xs text-slate-500 flex items-center gap-2">
              <RefreshCw className="w-3.5 h-3.5 animate-spin" /> Đang tổng hợp số liệu phản hồi...
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                <div className="p-2.5 rounded-lg border border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-950/40">
                  <div className="text-[10px] font-semibold text-blue-700 dark:text-blue-300">Tỷ lệ chính xác</div>
                  <div className="text-base font-black text-blue-900 dark:text-blue-100 tabular-nums">
                    {feedbackAnalytics.helpfulRatePct}%
                  </div>
                </div>
                <div className="p-2.5 rounded-lg border border-emerald-200 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950/40">
                  <div className="text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">Chính xác</div>
                  <div className="text-base font-black text-emerald-900 dark:text-emerald-100 tabular-nums">
                    {feedbackAnalytics.byRating.accurate}
                  </div>
                </div>
                <div className="p-2.5 rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/40">
                  <div className="text-[10px] font-semibold text-amber-700 dark:text-amber-300">Chưa đầy đủ</div>
                  <div className="text-base font-black text-amber-900 dark:text-amber-100 tabular-nums">
                    {feedbackAnalytics.byRating.incomplete}
                  </div>
                </div>
                <div className="p-2.5 rounded-lg border border-rose-200 bg-rose-50 dark:border-rose-800 dark:bg-rose-950/40">
                  <div className="text-[10px] font-semibold text-rose-700 dark:text-rose-300">Chưa chính xác</div>
                  <div className="text-base font-black text-rose-900 dark:text-rose-100 tabular-nums">
                    {feedbackAnalytics.byRating.inaccurate}
                  </div>
                </div>
                <div className="p-2.5 rounded-lg border border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-800/60">
                  <div className="text-[10px] font-semibold text-slate-600 dark:text-slate-300">Không liên quan</div>
                  <div className="text-base font-black text-slate-900 dark:text-slate-100 tabular-nums">
                    {feedbackAnalytics.byRating.irrelevant}
                  </div>
                </div>
              </div>

              {feedbackAnalytics.recentFeedback.length > 0 && (
                <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
                  {feedbackAnalytics.recentFeedback.slice(0, 6).map((fb) => (
                    <div
                      key={fb.id}
                      className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/50 text-[11px] flex flex-col sm:flex-row sm:items-center justify-between gap-1"
                    >
                      <div className="min-w-0">
                        <span className="font-bold text-slate-800 dark:text-slate-100 mr-1.5">
                          [{FEEDBACK_OPTIONS.find((o) => o.rating === fb.rating)?.label || fb.rating}]
                        </span>
                        <span className="text-slate-600 dark:text-slate-300">
                          {fb.correctionText || fb.comment || fb.question || 'Phản hồi nhanh'}
                        </span>
                      </div>
                      <span className="text-[10px] text-slate-400 shrink-0">{fb.verificationStatus}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Proactive Operational Insights Strip */}
      {preferences.proactiveAlertsEnabled && visibleInsights.length > 0 && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-[#DFE7F0] dark:border-slate-700 p-3 shadow-xs space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-bold text-[#263445] dark:text-white">
              <Bell className="w-3.5 h-3.5 text-amber-500" />
              <span>Cảnh báo & Gợi ý chủ động ({visibleInsights.length})</span>
              {insightsUpdatedAt && (
                <span className="text-[10px] font-medium text-slate-400">· {insightsUpdatedAt}</span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setInsightsCollapsed((c) => !c)}
              className="text-[11px] font-semibold text-[#1976D2] hover:underline cursor-pointer"
            >
              {insightsCollapsed ? 'Mở rộng' : 'Thu gọn'}
            </button>
          </div>
          {!insightsCollapsed && (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2">
              {visibleInsights.map((ins) => (
                <div
                  key={ins.id}
                  className={`p-2.5 rounded-lg border space-y-1.5 ${insightSeverityClasses[ins.severity]}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-bold min-w-0">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{ins.title}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setDismissedInsightIds((p) => ({ ...p, [ins.id]: true }))}
                      className="opacity-60 hover:opacity-100 cursor-pointer shrink-0"
                      title="Ẩn gợi ý này"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <p className="text-[11px] opacity-90 leading-snug">{ins.summary}</p>
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      onClick={() =>
                        void handleSend(`Phân tích chi tiết cảnh báo: "${ins.title}". ${ins.recommendedAction || ''}`)
                      }
                      disabled={isLoading}
                      className="text-[11px] font-bold underline cursor-pointer"
                    >
                      Hỏi AI chi tiết
                    </button>
                    {ins.targetModule && onNavigateModule && (
                      <button
                        type="button"
                        onClick={() => onNavigateModule(ins.targetModule!)}
                        className="text-[11px] font-semibold opacity-80 hover:opacity-100 inline-flex items-center gap-0.5 cursor-pointer"
                      >
                        <span>Mở phân hệ</span>
                        <ArrowRight className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Quick Prompts */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        <span className="text-xs font-bold text-slate-500 shrink-0 flex items-center gap-1">
          <Sparkles className="w-3.5 h-3.5 text-amber-500" />
          Gợi ý:
        </span>
        {quickPrompts.map((item, i) => (
          <button
            key={i}
            type="button"
            onClick={() => void handleSend(item.query)}
            disabled={isLoading}
            className="px-3 py-1.5 bg-white dark:bg-slate-900 hover:bg-blue-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700 transition shrink-0 shadow-2xs flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
          >
            <span>{item.label}</span>
            <ArrowRight className="w-3 h-3 text-slate-400" />
          </button>
        ))}
      </div>

      {/* Main Chat Window */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-[#DFE7F0] dark:border-slate-700 shadow-xs flex flex-col h-[580px]">
        <div className="flex-1 p-4 md:p-5 overflow-y-auto space-y-4 custom-scrollbar">
          {messages.map((msg) => {
            const isUser = msg.sender === 'user';
            return (
              <div
                key={msg.id}
                className={`flex gap-3 ${isUser ? 'justify-end' : 'justify-start'}`}
              >
                {!isUser && (
                  <div className="w-8 h-8 rounded-lg bg-[#1976D2] text-white flex items-center justify-center shrink-0 mt-0.5 shadow-xs">
                    <Bot className="w-4 h-4" />
                  </div>
                )}

                <div
                  className={`max-w-3xl min-w-0 rounded-xl p-4 space-y-3 ${
                    isUser
                      ? 'bg-[#1976D2] text-white rounded-tr-none shadow-xs'
                      : 'bg-[#F4F7FB] dark:bg-slate-800/80 text-[#263445] dark:text-slate-100 border border-[#DFE7F0] dark:border-slate-700 rounded-tl-none'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-black/10 dark:border-white/10 text-[11px]">
                    <span className="font-bold opacity-90">
                      {isUser ? 'Bạn' : preferences.assistantName || 'Trợ Lý Chuyên Môn CLS'}
                    </span>
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      {!isUser && msg.usedWebSearch && (
                        <span className="font-semibold text-emerald-700 dark:text-emerald-300 inline-flex items-center gap-1">
                          <Globe className="w-3 h-3" />
                          <span>Internet</span>
                        </span>
                      )}
                      {!isUser && msg.modelUsed && (
                        <span className="font-medium text-slate-500 dark:text-slate-400">
                          {formatAssistantSourceLabel(msg.modelUsed)}
                        </span>
                      )}
                      {!isUser && msg.dataFreshness?.retrievedAtVN && (
                        <span
                          className="inline-flex items-center gap-1 text-[10px] text-slate-500 dark:text-slate-400"
                          title="Thời điểm đối soát dữ liệu thực tế"
                        >
                          <Clock className="w-3 h-3" />
                          <span>{msg.dataFreshness.retrievedAtVN}</span>
                        </span>
                      )}
                      <span className="opacity-70 tabular-nums">{msg.timestamp}</span>
                      {!isUser && (
                        <button
                          type="button"
                          onClick={() => handleCopy(msg.id, msg.content)}
                          className="p-1 hover:bg-slate-200 dark:hover:bg-slate-700 rounded transition cursor-pointer"
                          title="Sao chép câu trả lời"
                        >
                          {copiedId === msg.id ? (
                            <Check className="w-3.5 h-3.5 text-emerald-500" />
                          ) : (
                            <Copy className="w-3.5 h-3.5 opacity-60" />
                          )}
                        </button>
                      )}
                    </div>
                  </div>

                  {msg.aiWarning && (
                    <div className="px-3 py-2 rounded-lg bg-slate-100/90 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 text-[11px] text-slate-600 dark:text-slate-300 flex items-start gap-2">
                      <Info className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />
                      <span>{sanitizeWarningNotice(msg.aiWarning)}</span>
                    </div>
                  )}

                  {msg.newlyLearnedNote && (
                    <div className="p-2.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 text-[11px] text-indigo-800 dark:text-indigo-200 flex items-start gap-2">
                      <Brain className="w-3.5 h-3.5 text-indigo-600 shrink-0 mt-0.5" />
                      <span>
                        <strong>Đã lưu vào bộ nhớ riêng của bạn:</strong> {msg.newlyLearnedNote}
                      </span>
                    </div>
                  )}

                  {/* Highlighted Live Metrics */}
                  {!isUser && msg.highlightedMetrics && msg.highlightedMetrics.length > 0 && (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      {msg.highlightedMetrics.map((m, idx) => (
                        <div
                          key={idx}
                          className={`p-2.5 rounded-lg border text-left ${
                            metricToneClasses[m.tone || 'slate'] || metricToneClasses.slate
                          }`}
                        >
                          <div className="text-[10px] font-semibold opacity-80 truncate">
                            {m.label}
                          </div>
                          <div className="text-sm font-black mt-0.5 truncate tabular-nums">{m.value}</div>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Formatted Message Text */}
                  {isUser ? (
                    <div className="text-xs sm:text-[13px] leading-relaxed whitespace-pre-line font-medium">
                      {msg.content}
                    </div>
                  ) : (
                    <MarkdownContent content={msg.content} />
                  )}

                  {/* Confirmation-Gated Pending Action Draft Cards */}
                  {!isUser && msg.pendingActions && msg.pendingActions.length > 0 && (
                    <div className="space-y-2.5">
                      {msg.pendingActions.map((draft) => {
                        const isPending = draft.status === 'pending';
                        const isTask = draft.draftType === 'create_task';
                        return (
                          <div
                            key={draft.id}
                            className={`rounded-xl border p-3.5 space-y-2.5 ${
                              draft.status === 'confirmed'
                                ? 'border-emerald-300 bg-emerald-50/70 dark:border-emerald-800 dark:bg-emerald-950/30'
                                : draft.status === 'cancelled'
                                ? 'border-slate-300 bg-slate-100/70 dark:border-slate-700 dark:bg-slate-800/40 opacity-75'
                                : 'border-[#1976D2]/40 bg-white dark:bg-slate-900'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2 text-xs font-bold text-[#263445] dark:text-white">
                                <FileCheck2 className="w-4 h-4 text-[#1976D2]" />
                                <span>
                                  {isTask
                                    ? 'Bản nháp Công việc (Chờ xác nhận)'
                                    : 'Bản nháp Thông báo khoa (Chờ xác nhận)'}
                                </span>
                              </div>
                              <span
                                className={`text-[11px] font-bold ${
                                  draft.status === 'confirmed'
                                    ? 'text-emerald-700 dark:text-emerald-400'
                                    : draft.status === 'cancelled'
                                    ? 'text-slate-500'
                                    : 'text-[#1976D2]'
                                }`}
                              >
                                {draft.status === 'confirmed'
                                  ? 'Đã lưu vào hệ thống'
                                  : draft.status === 'cancelled'
                                  ? 'Đã hủy bản nháp'
                                  : 'Chưa ghi dữ liệu'}
                              </span>
                            </div>

                            {isPending && (
                              <div className="space-y-2">
                                <input
                                  type="text"
                                  value={String(getDraftField(draft, 'title'))}
                                  onChange={(e) => setDraftField(draft.id, 'title', e.target.value)}
                                  placeholder="Tiêu đề"
                                  className="w-full px-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs font-semibold text-[#263445] dark:text-slate-100 outline-none focus:border-[#1976D2]"
                                />
                                {isTask ? (
                                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                    <input
                                      type="date"
                                      value={String(getDraftField(draft, 'dueDate')).slice(0, 10)}
                                      onChange={(e) => setDraftField(draft.id, 'dueDate', e.target.value)}
                                      className="px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs text-[#263445] dark:text-slate-100"
                                    />
                                    <input
                                      type="text"
                                      value={String(getDraftField(draft, 'assignee'))}
                                      onChange={(e) => setDraftField(draft.id, 'assignee', e.target.value)}
                                      placeholder="Người phụ trách"
                                      className="px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs text-[#263445] dark:text-slate-100"
                                    />
                                    <select
                                      value={String(getDraftField(draft, 'priority') || 'Trung bình')}
                                      onChange={(e) => setDraftField(draft.id, 'priority', e.target.value)}
                                      className="px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs text-[#263445] dark:text-slate-100"
                                    >
                                      <option value="Thấp">Thấp</option>
                                      <option value="Trung bình">Trung bình</option>
                                      <option value="Cao">Cao</option>
                                      <option value="Khẩn cấp">Khẩn cấp</option>
                                    </select>
                                  </div>
                                ) : (
                                  <div className="space-y-2">
                                    <textarea
                                      rows={2}
                                      value={String(getDraftField(draft, 'content'))}
                                      onChange={(e) => setDraftField(draft.id, 'content', e.target.value)}
                                      placeholder="Nội dung thông báo"
                                      className="w-full px-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs text-[#263445] dark:text-slate-100 outline-none focus:border-[#1976D2]"
                                    />
                                    <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-rose-700 dark:text-rose-300 cursor-pointer">
                                      <input
                                        type="checkbox"
                                        checked={Boolean(getDraftField(draft, 'isUrgent'))}
                                        onChange={(e) => setDraftField(draft.id, 'isUrgent', e.target.checked)}
                                      />
                                      <span>Đánh dấu Thông báo khẩn</span>
                                    </label>
                                  </div>
                                )}

                                <div className="flex items-center justify-end gap-2 pt-1">
                                  <button
                                    type="button"
                                    onClick={() => updateDraftStatusInMessages(msg.id, draft.id, 'cancelled')}
                                    disabled={processingDraftId === draft.id}
                                    className="px-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                                  >
                                    Hủy bỏ
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleConfirmDraft(msg.id, draft)}
                                    disabled={processingDraftId === draft.id}
                                    className="px-3.5 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] disabled:opacity-50 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                                  >
                                    <CheckCircle2 className="w-3.5 h-3.5" />
                                    <span>
                                      {processingDraftId === draft.id ? 'Đang xác nhận...' : 'Xác nhận & Lưu'}
                                    </span>
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Action Checklist */}
                  {!isUser && msg.actionChecklist && msg.actionChecklist.length > 0 && (
                    <div className="bg-white dark:bg-slate-900 p-3 rounded-lg border border-slate-200 dark:border-slate-700 space-y-1.5">
                      <div className="text-[11px] font-black text-blue-700 dark:text-blue-400 flex items-center gap-1.5 uppercase tracking-wide">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Khuyến Nghị Hành Động
                      </div>
                      <div className="space-y-1">
                        {msg.actionChecklist.map((step, idx) => (
                          <div key={idx} className="text-xs text-slate-700 dark:text-slate-200 flex items-start gap-2">
                            <span className="w-4 h-4 rounded-full bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300 font-bold text-[10px] flex items-center justify-center shrink-0 mt-0.5">
                              {idx + 1}
                            </span>
                            <span>{step}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Internet Grounding Citations */}
                  {!isUser && msg.webSources && msg.webSources.length > 0 && (
                    <div className="bg-white dark:bg-slate-900 p-3 rounded-lg border border-emerald-200 dark:border-emerald-800/70 space-y-1.5">
                      <div className="text-[10px] font-black text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5 uppercase tracking-wide">
                        <Globe className="w-3.5 h-3.5" />
                        Nguồn Tham Khảo Internet
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {msg.webSources
                          .map((src) => ({
                            ...src,
                            safeUri: sanitizeExternalUrl(src.uri, { allowInternalFiles: false, fallback: '' })
                          }))
                          .filter((src) => Boolean(src.safeUri))
                          .map((src, wIdx) => (
                            <a
                              key={wIdx}
                              href={src.safeUri}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 border border-emerald-200 dark:border-emerald-800 text-[11px] font-semibold text-emerald-800 dark:text-emerald-200 transition max-w-xs truncate"
                            >
                              <span className="truncate">{src.title}</span>
                              <ExternalLink className="w-3 h-3 shrink-0" />
                            </a>
                          ))}
                      </div>
                    </div>
                  )}

                  {/* Data Sources Cited */}
                  {!isUser && msg.dataSourcesUsed && msg.dataSourcesUsed.length > 0 && (
                    <div className="pt-1 flex flex-wrap items-center gap-1.5">
                      <span className="text-[10px] font-bold text-slate-400 uppercase">Nguồn dữ liệu:</span>
                      {msg.dataSourcesUsed.map((src, sIdx) => (
                        <span
                          key={sIdx}
                          className="px-2 py-0.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-[10px] font-semibold text-slate-600 dark:text-slate-300"
                        >
                          {src}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* 4-State Verified Learning Feedback Controls */}
                  {!isUser && msg.id !== 'welcome-1' && (
                    <div className="pt-1.5 border-t border-slate-200/70 dark:border-slate-700/70 space-y-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {FEEDBACK_OPTIONS.map((opt) => {
                          const isSelected = msg.feedbackRating === opt.rating;
                          return (
                            <button
                              key={opt.rating}
                              type="button"
                              onClick={() => void handleQuickFeedback(msg, opt.rating)}
                              className={`px-2 py-1 rounded-md border text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer transition ${
                                isSelected
                                  ? opt.activeCls
                                  : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'
                              }`}
                            >
                              {opt.rating === 'accurate' ? (
                                <ThumbsUp className="w-3 h-3" />
                              ) : opt.rating === 'incomplete' ? (
                                <HelpCircle className="w-3 h-3" />
                              ) : (
                                <ThumbsDown className="w-3 h-3" />
                              )}
                              <span>{opt.label}</span>
                            </button>
                          );
                        })}
                      </div>

                      {msg.feedbackVerificationNote && (
                        <div className="text-[11px] px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 flex items-start gap-1.5">
                          <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />
                          <span>{msg.feedbackVerificationNote}</span>
                        </div>
                      )}

                      {teachingMsgId === msg.id && (
                        <div className="flex flex-col sm:flex-row gap-2 bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-indigo-200 dark:border-indigo-800">
                          <input
                            type="text"
                            value={correctionText}
                            onChange={(e) => setCorrectionText(e.target.value)}
                            placeholder="Nhập nhận xét hoặc điều chỉnh (hệ thống sẽ đối chiếu với dữ liệu gốc được phép xem)..."
                            className="flex-1 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-800 dark:text-slate-100 outline-none focus:border-indigo-500"
                          />
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void handleSubmitDetailedFeedback(msg)}
                              disabled={submittingFeedback}
                              className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white text-xs font-bold cursor-pointer"
                            >
                              {submittingFeedback ? 'Đang gửi...' : 'Gửi đối soát'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setTeachingMsgId(null)}
                              className="px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-xs font-semibold cursor-pointer"
                            >
                              Hủy
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Follow-up Suggestions */}
                  {!isUser && msg.suggestedFollowUps && msg.suggestedFollowUps.length > 0 && (
                    <div className="pt-1 flex flex-wrap gap-1.5">
                      {msg.suggestedFollowUps.map((fup, fIdx) => (
                        <button
                          key={fIdx}
                          type="button"
                          onClick={() => void handleSend(fup)}
                          disabled={isLoading}
                          className="px-2.5 py-1 rounded-lg bg-blue-50/80 dark:bg-blue-950/40 hover:bg-blue-100 dark:hover:bg-blue-900/50 border border-blue-200 dark:border-blue-800 text-[11px] font-semibold text-blue-700 dark:text-blue-300 transition flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                        >
                          <span>{fup}</span>
                          <ArrowRight className="w-3 h-3" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {isUser && (
                  <div className="w-8 h-8 rounded-lg bg-[#1976D2] text-white flex items-center justify-center shrink-0 mt-0.5 shadow-xs">
                    <User className="w-4 h-4" />
                  </div>
                )}
              </div>
            );
          })}

          {isLoading && (
            <div className="flex gap-3 justify-start items-center">
              <div className="w-8 h-8 rounded-lg bg-[#1976D2] text-white flex items-center justify-center shrink-0">
                <Bot className="w-4 h-4" />
              </div>
              <div className="p-3 bg-[#F4F7FB] dark:bg-slate-800 rounded-xl rounded-tl-none border border-[#DFE7F0] dark:border-slate-700 flex items-center gap-2 text-xs text-[#718096] dark:text-slate-300">
                <RefreshCw className="w-3.5 h-3.5 animate-spin text-[#1976D2]" />
                <span>
                  {webSearchEnabled
                    ? 'Đang phân tích dữ liệu khoa & tra cứu tri thức Internet...'
                    : 'Đang đối soát số liệu trực tiếp, bảng chấm công, lịch trực & SOP...'}
                </span>
              </div>
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Input Form */}
        <div className="p-3 bg-[#F4F7FB] dark:bg-slate-800/60 border-t border-[#DFE7F0] dark:border-slate-800 rounded-b-xl">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSend();
            }}
            className="flex items-center gap-2"
          >
            <input
              type="text"
              value={inputQuery}
              onChange={(e) => setInputQuery(e.target.value)}
              placeholder="Hỏi về phép năm, xung đột lịch trực, số ca, thiết bị hoặc nhờ soạn nháp công việc..."
              className="flex-1 bg-white dark:bg-slate-900 px-4 py-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 text-xs sm:text-sm font-medium text-[#263445] dark:text-slate-100 placeholder-slate-400 outline-none focus:border-[#1976D2] focus:ring-2 focus:ring-[#1976D2]/20 transition"
            />
            <button
              type="submit"
              disabled={!inputQuery.trim() || isLoading}
              className="px-4 py-2.5 bg-[#1976D2] hover:bg-[#155A9C] disabled:opacity-50 text-white text-xs sm:text-sm font-bold rounded-lg transition shadow-xs flex items-center gap-1.5 shrink-0 cursor-pointer"
            >
              <Send className="w-4 h-4" />
              <span className="hidden sm:inline">Gửi câu hỏi</span>
            </button>
          </form>
        </div>
      </div>
    </div>
  );
};
