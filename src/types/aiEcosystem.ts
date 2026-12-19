export interface KeyMetricsSummary {
  totalCases: number;
  averageCases: number;
  diffPercentage: number;
  bhytCount: number;
  bhytPercentage: number;
  vienPhiCount: number;
  vienPhiPercentage: number;
  emergencyCount: number;
  tatAverageMinutes: number | null;
  onLeaveTodayCount?: number;
}

export interface OperationalHotspot {
  area: string; // e.g. "Phòng Siêu Âm Tim - SA-02"
  serviceName: string;
  caseCount: number;
  capacityLimit: number;
  utilizationRate: number; // percentage e.g. 135%
  status: 'OVERLOAD' | 'HIGH' | 'NORMAL';
  issueDescription: string;
}

export interface EquipmentIncident {
  equipmentId: string;
  equipmentName: string;
  room: string;
  severity: 'CRITICAL' | 'WARNING' | 'INFO';
  timestamp: string;
  description: string;
  impact: string;
  actionTaken: string;
}

export interface StaffingRecommendation {
  role: string; // e.g. "Bác sĩ Chẩn đoán hình ảnh"
  targetRoom: string; // e.g. "Phòng Siêu âm SA-02"
  shiftTime: string; // e.g. "07:30 - 11:30"
  rationale: string;
  suggestedStaffName?: string;
}

export interface MorningBriefingData {
  id: string;
  reportDate: string; // YYYY-MM-DD
  generatedAt: string; // ISO or formatted
  headline: string;
  executiveSummary: string;
  metrics: KeyMetricsSummary;
  hotspots: OperationalHotspot[];
  equipmentIssues: EquipmentIncident[];
  staffingRecommendations: StaffingRecommendation[];
  actionChecklist: string[];
  directorNotes?: string;
}

// Pillar 2: Predictive Workload & Rostering
export interface DayForecast {
  date: string; // YYYY-MM-DD
  dayOfWeek: string; // "Thứ Hai", "Thứ Ba"...
  isWeekend: boolean;
  predictedTotal: number;
  lowerBound: number;
  upperBound: number;
  cdhaPredicted: number; // Chẩn đoán hình ảnh
  xetNghiemPredicted: number; // Xét nghiệm
  thamDoCnPredicted: number; // Thăm dò chức năng & Nội soi
  surgeRiskFactor: 'HIGH' | 'MEDIUM' | 'LOW';
  weatherOrEventContext: string;
}

export interface HourlyRosterSlot {
  timeSlot: string; // e.g. "07:30 - 09:30"
  periodName: string; // "Cao điểm sáng 1 - Lấy mẫu & Khám ngoại trú"
  expectedVolume: number; // số ca
  recommendedDoctors: number;
  recommendedTechnicians: number;
  recommendedReceivers: number;
  expectedTATMin: number;
  standardTATMin: number;
  keyDirectives: string[];
}

export interface WorkloadForecastResponse {
  forecastRange: string;
  totalPredictedWeek: number;
  peakDay: string;
  dailyForecasts: DayForecast[];
  hourlyRostering: HourlyRosterSlot[];
  hourlyRosteringByDay?: Record<string, HourlyRosterSlot[]>;
  departmentBreakdown: {
    cdha: number;
    xetNghiem: number;
    thamDoChucNang: number;
  };
  departmentSharePercentages?: {
    xetNghiem: number;
    cdha: number;
    thamDoChucNang: number;
  };
  weekendRangeText?: string;
  weekOverWeekDeltaPct?: number | null;
  expectedTATMinutes?: number | null;
  tatComparisonNote?: string;
  tatOptimizationInsights: string[];
}

// Pillar 3: ISO 15189 & SOP Copilot
export interface SOPReference {
  sopCode: string; // e.g. "SOP-CLS-XN-04"
  isoClause: string; // e.g. "ISO 15189:2022 Điều 7.3.7"
  title: string;
  category: 'XÉT NGHIỆM' | 'CĐHA' | 'NỘI SOI' | 'AN TOÀN BỨC XẠ' | 'KIỂM SOÁT NHIỄM KHUẨN' | 'QUẢN LÝ THIẾT BỊ';
  effectiveDate: string;
  downloadUrl?: string;
}

export interface ISOCopilotChatMessage {
  id: string;
  sender: 'user' | 'assistant';
  timestamp: string;
  content: string;
  references?: SOPReference[];
  actionChecklist?: string[];
  warningNote?: string;
  urgencyLevel?: 'NORMAL' | 'URGENT' | 'HIGH_RISK';
}

// Pillar 4: Predictive Maintenance AI
export interface EquipmentHealthRiskItem {
  id: string;
  name: string;
  code: string;
  model: string;
  department: string;
  room: string;
  installedYear: number;
  totalOperatingHours: number;
  cumulativeCases: number;
  daysSinceLastMaintenance: number;
  sensorTempC: number | null;
  sensorHumidityPct: number | null;
  iotSensorConnected?: boolean;
  maintenanceCount?: number;
  repairCount?: number;
  unresolvedRepairCount?: number;
  failureProbabilityPct: number; // 0 - 100%
  healthScore: number; // 0 - 100
  riskLevel: 'CRITICAL_RISK' | 'HIGH_RISK' | 'MODERATE_RISK' | 'HEALTHY';
  criticalComponent: string; // "Bóng phát tia X-quang Varian", "Đầu dò Phased Array S5-1"...
  componentRULDays: number; // Remaining Useful Life in days
  predictedFailureWindow: string; // "7 - 14 ngày tới"
  recommendedAction: string;
  partsToOrder: string[];
  estimatedDowntimeHoursIfFailed: number;
}

export interface PredictiveMaintenanceSummary {
  totalMonitoredEquipment: number;
  criticalRiskCount: number;
  highRiskCount: number;
  healthyCount: number;
  avgDepartmentHealthScore: number;
  urgentPartsAlertsCount: number;
  equipmentList: EquipmentHealthRiskItem[];
}

export interface SmartAssistantMetricChip {
  label: string;
  value: string;
  tone?: 'blue' | 'emerald' | 'amber' | 'rose' | 'indigo' | 'slate';
}

export interface SmartAssistantWebSource {
  title: string;
  uri: string;
}

export interface DataFreshnessStamp {
  retrievedAtIso: string;
  retrievedAtVN: string;
  contextGeneratedAt?: string;
  todayIso: string;
  todayVN: string;
  sourceMode: 'postgres_live' | 'file_store_and_context';
}

export interface PendingActionDraft {
  id: string;
  draftType: 'create_task' | 'create_announcement';
  title: string;
  summary: string;
  requiresConfirmation: true;
  status: 'pending' | 'confirmed' | 'cancelled';
  payload: Record<string, any>;
}

export interface IsolatedMemoryItem {
  id: string;
  userId: string;
  scope: 'personal' | 'department_rule';
  category: 'fact' | 'preference' | 'rule' | 'correction';
  content: string;
  source: 'auto' | 'user' | 'feedback' | 'telegram';
  verifiedStatus?: 'verified' | 'unverified_note' | 'preference' | 'policy_blocked';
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
  verificationStatus:
    | 'verified_record'
    | 'preference_saved'
    | 'mismatch_flagged'
    | 'needs_review'
    | 'rejected_policy';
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

export interface ProactiveOperationalInsight {
  id: string;
  category: 'leave' | 'attendance' | 'schedule_conflict' | 'task' | 'equipment' | 'certificate';
  severity: 'CRITICAL' | 'WARNING' | 'INFO';
  title: string;
  summary: string;
  recommendedAction?: string;
  targetModule?: string;
  count?: number;
}

export interface SmartAssistantMessage {
  id: string;
  sender: 'user' | 'assistant';
  timestamp: string;
  content: string;
  highlightedMetrics?: SmartAssistantMetricChip[];
  actionChecklist?: string[];
  dataSourcesUsed?: string[];
  webSources?: SmartAssistantWebSource[];
  searchQueries?: string[];
  usedWebSearch?: boolean;
  newlyLearnedNote?: string;
  feedback?: 'up' | 'down';
  feedbackRating?: AiFeedbackRating;
  feedbackVerificationNote?: string;
  suggestedFollowUps?: string[];
  modelUsed?: string;
  usedLiveContext?: boolean;
  aiWarning?: string;
  dataFreshness?: DataFreshnessStamp;
  pendingActions?: PendingActionDraft[];
}

export type TelegramBotMode =
  | 'polling'
  | 'standby'
  | 'paused'
  | 'conflict'
  | 'webhook'
  | 'unconfigured';

export interface TelegramBotStatus {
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

export interface TelegramExclusivityReport {
  checkedAt: string;
  botId?: number;
  botUsername?: string;
  botFirstName?: string;
  isExclusive: boolean;
  statusCode: 'EXCLUSIVE' | 'EXTERNAL_WEBHOOK' | 'EXTERNAL_POLLING' | 'CONFLICT_RETRY';
  summary: string;
  webhookUrl: string;
  pendingUpdateCount: number;
  externalListenerDetected: boolean;
  leaseSupported: boolean;
  leaseHolderHost?: string;
  leaseHeldByThisInstance: boolean;
}

export interface TelegramPairingCodeResponse {
  code: string;
  createdAt: string;
  expiresAt: string;
  expiresInSeconds?: number;
  botUsername?: string;
  userId?: string;
  userName?: string;
  linkedStaffUserId?: string;
}

export interface TelegramPairingRecord {
  senderId: string;
  fullName: string;
  matchedName?: string;
  userId?: string;
  linkedStaffUserId?: string;
  department?: string;
  role?: string;
  telegramUsername?: string;
  updatedAt: string;
  verified?: boolean;
  pairedVia?: 'otp_pairing' | 'admin_config';
}

export interface TelegramPairingStatusResponse {
  userId: string;
  userName: string;
  linkedStaffUserId?: string;
  isAdmin: boolean;
  activeCode: TelegramPairingCodeResponse | null;
  pairings: TelegramPairingRecord[];
}
