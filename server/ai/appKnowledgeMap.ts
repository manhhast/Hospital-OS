export interface AppModuleSpec {
  id: string;
  title: string;
  category:
    | 'executive'
    | 'operations'
    | 'hr_attendance'
    | 'quality_docs'
    | 'communication'
    | 'system_admin';
  dataSources: string[];
  keyEntities: string[];
  businessRules: string[];
  rbacRules: string;
}

export const CLS_APP_KNOWLEDGE_MAP: AppModuleSpec[] = [
  {
    id: 'overview',
    title: 'Tổng quan Hệ thống & Giao ban Số liệu (Overview & Morning Briefing)',
    category: 'executive',
    dataSources: [
      'app_report_archives / his_report_services + his_report_cells',
      'app_buckets.tasks',
      'app_buckets.equipment',
      'attendanceStore (leaveRequests + records)',
    ],
    keyEntities: ['ServiceReport', 'MorningBriefing', 'ScheduledAlert'],
    businessRules: [
      'Tổng số ca thực hiện = tổng (BH + ND) trên tất cả dịch vụ kỹ thuật hợp lệ của ngày/tháng.',
      'Mỗi dịch vụ tách rõ Bảo hiểm Y tế (BH) và Ngoài định mức / Dịch vụ (ND). Giá trị "LT" là làm thêm / ghi chú định tính (không cộng số học).',
      'TAT (Thời gian trả kết quả) chỉ hiển thị khi có số đo thực tế từ LIS; nếu chưa kết nối đo LIS thì báo null / "Chưa đo LIS", tuyệt đối không tự bịa số phút.',
      'Chuyên mục Người nghỉ hôm nay tổng hợp từ cả đơn nghỉ phép đã duyệt trên Lịch nghỉ và ô ký hiệu nghỉ trên Bảng chấm công.',
    ],
    rbacRules: 'Tất cả người dùng đã đăng nhập xem tổng hợp điều hành; dữ liệu chi tiết từng nhân sự tuân theo 5 tầng RBAC.',
  },
  {
    id: 'reports',
    title: 'Báo cáo & Thống kê Dịch vụ Kỹ thuật (Service Reports)',
    category: 'executive',
    dataSources: [
      'app_report_archives',
      'his_report_services',
      'his_report_cells',
      'scheduled_alerts (11:30 & 13:02)',
    ],
    keyEntities: ['MonthlyReportArchive', 'ServiceRow', 'DailyCell(bh, nd)'],
    businessRules: [
      'Phân nhóm 5 chuyên ngành chính: Xét nghiệm, Siêu âm, X-Quang & CLVT, Nội soi, Điện tim & Lưu huyết não.',
      'So sánh biến động: ngày báo cáo gần nhất có dữ liệu so với ngày liền trước và cùng kỳ/lũy kế tháng.',
      'Lệnh /tomtat và /giaoban trên Telegram dùng chung một bộ tính toán chuẩn với bảng báo cáo dịch vụ kỹ thuật.',
    ],
    rbacRules: 'Trưởng bộ phận/Trưởng phòng lọc theo nhóm dịch vụ được phép; Admin/Trưởng khoa xem toàn Khoa.',
  },
  {
    id: 'attendance',
    title: 'Bảng Chấm công Tháng & Quỹ Phép Năm (Attendance & Annual Leave)',
    category: 'hr_attendance',
    dataSources: [
      'his_attendance_records / app_meta attendanceStore',
      'his_attendance_leave_requests (Lịch đăng ký nghỉ)',
      'his_attendance_leave_balances (Quỹ phép đầu kỳ, điều chỉnh, kết chuyển, manualMonthlyOverride)',
      'his_attendance_symbols (Trọng số công & annualLeaveWeight)',
    ],
    keyEntities: [
      'AttendanceRecordCell',
      'AttendanceLeaveRequest',
      'AnnualLeaveBalanceRecord',
      'EmployeeAnnualLeaveSummary',
    ],
    businessRules: [
      'Hàm chuẩn duy nhất là calculateEmployeeAnnualLeaveSummary trong src/utils/attendanceEngine.ts.',
      'Tổng quỹ phép năm = Đầu kỳ + Phép gốc (12) + Cộng đặc điểm nghề nghiệp (NN) + Thâm niên (5 năm +1, TN) + Điều chỉnh duyệt + Kết chuyển hợp lệ.',
      'Chống trừ trùng (Anti-double-deduction): Nếu cùng một ngày YYYY-MM-DD xuất hiện cả ô chấm công phép năm và Đơn nghỉ phép năm đã duyệt (Approved), hệ thống lấy max(attWeight, reqWeight) chứ KHÔNG cộng dồn.',
      'Ưu tiên ghi đè tháng thủ công (manualMonthlyOverride): Nếu tháng có manualMonthlyOverride > 0 thì lấy trực tiếp giá trị điều chỉnh đó cho tháng.',
      'Đơn chờ duyệt (Submitted) hiển thị ở cột Chờ duyệt, KHÔNG trừ vào số phép còn lại.',
      'Định dạng hiển thị chuẩn giống Web UI: "Đã nghỉ: X (Yc/Zn)" trong đó Yc là số ngày nghỉ cả ngày, Zn là số lượt nghỉ nửa ngày; Còn lại = Quỹ phép - Đã nghỉ (có thể âm nếu nghỉ vượt quỹ).',
      'Trạng thái "Nghỉ không lương" trong kỳ là loại hình nghỉ tạm thời (unpaid leave), KHÁC hoàn toàn với trạng thái "Đã nghỉ việc" (resigned/terminated).',
      'Khi người dùng yêu cầu "Chỉ kiểm tra trong các bảng chấm công", tách riêng số liệu ghi nhận trực tiếp trên ô bảng chấm công các tháng (attendance-only) và đối chiếu giải thích sự khác biệt với đơn nghỉ phép đã duyệt.',
    ],
    rbacRules: 'Admin & Trưởng khoa xem toàn bộ; Trưởng bộ phận/Trưởng phòng xem nhân sự thuộc phạm vi; Staff chỉ được xem bảng công và quỹ phép của chính mình.',
  },
  {
    id: 'leave',
    title: 'Quản lý Đăng ký Nghỉ & Đồng bộ Google Sheet (Leave Management)',
    category: 'hr_attendance',
    dataSources: [
      'attendanceStore.leaveRequests',
      'app_buckets.leave_requests',
      'leaveSheetStore (Google Apps Script sync)',
    ],
    keyEntities: ['LeaveRequest', 'AttendanceLeaveRequest'],
    businessRules: [
      'Loại nghỉ gồm: Phép năm (annual_leave), Nghỉ bù (compensatory), Nghỉ không lương (unpaid), Nghỉ ốm/Thai sản (sick/maternity), Công tác/Đào tạo.',
      'Chỉ đơn trạng thái Approved mới tính vào ngày phép đã sử dụng (annual_leave) và quân số nghỉ trong ngày.',
      'Lịch đồng bộ Google Sheet chạy định kỳ theo cấu hình (ví dụ mỗi 5 phút) hoặc kích hoạt thủ công.',
    ],
    rbacRules: 'Admin/Trưởng khoa duyệt và xem tất cả; Staff chỉ xem đơn cá nhân và lịch nghỉ chung được phép.',
  },
  {
    id: 'weekly_roster',
    title: 'Lịch Công tác Tuần & Phân công Trực (Weekly Roster & Shifts)',
    category: 'operations',
    dataSources: [
      'weeklyRosterStore (his_weekly_roster_overrides)',
      'app_buckets.shifts',
      'app_buckets.work_task_rows',
    ],
    keyEntities: ['WeeklyRosterDay', 'ShiftDuty', 'WorkTaskRow', 'ShiftSwapRequest'],
    businessRules: [
      'Lịch trực và phân công phòng thể hiện ai đang trực ở phòng/máy nào theo từng ngày và ca (Sáng, Chiều, Đêm, Thường trực 24/24).',
      'Cần đối chiếu chéo Lịch trực với Lịch nghỉ phép để phát hiện xung đột (ví dụ nhân sự có tên trực nhưng đang nghỉ phép cùng ngày).',
    ],
    rbacRules: 'Thông tin lịch trực vận hành chung được xem theo phòng/khoa; thông tin riêng tư cá nhân (SĐT, lý do nghỉ nhạy cảm) được lọc theo tầng RBAC.',
  },
  {
    id: 'staff',
    title: 'Nhân sự & Chứng chỉ Hành nghề (Staff & Certificates)',
    category: 'hr_attendance',
    dataSources: ['app_buckets.staff_profiles', 'app_buckets.users'],
    keyEntities: ['StaffProfile', 'User', 'CertificateItem'],
    businessRules: [
      'Phân biệt trạng thái làm việc: "Đang làm việc" vs "Nghỉ thai sản / Nghỉ không lương dài hạn" vs "Đã nghỉ việc" (chỉ loại khỏi quân số hiện hành khi đã nghỉ việc thực sự).',
      'Theo dõi chứng chỉ hành nghề, chứng chỉ An toàn bức xạ (ATBX), ngày cấp/hạn gia hạn và đào tạo CME.',
    ],
    rbacRules: 'Admin & Trưởng khoa xem đầy đủ; Trưởng bộ phận/Trưởng phòng xem phạm vi được giao; Staff chỉ xem thông tin cơ bản danh bạ và hồ sơ đầy đủ của bản thân.',
  },
  {
    id: 'equipment',
    title: 'Máy móc, Thiết bị Y tế & Bảo trì Dự đoán (Equipment & Predictive Maintenance)',
    category: 'operations',
    dataSources: [
      'app_buckets.equipment',
      'app_buckets.equipment_duration_defaults',
      'app_buckets.rooms',
    ],
    keyEntities: ['EquipmentItem', 'MaintenanceLog', 'RepairLog', 'SafetyViolationItem', 'OEE'],
    businessRules: [
      'Theo dõi 4 mốc pháp lý/kỹ thuật: Giấy phép hoạt động, Hiệu chuẩn ISO 15189/22870, Kiểm định An toàn Bức xạ (ATBX), Bảo trì định kỳ.',
      'Máy có trạng thái "Sự cố hỏng hóc" hoặc vi phạm LOTO không được tiếp tục nhận ca nếu chưa khắc phục.',
      'Bảo trì dự đoán dựa trên tuổi thiết bị, số lần sửa chữa gần đây, ngày đến hạn kiểm định/bảo trì và sản lượng ca thực tế.',
    ],
    rbacRules: 'Admin/Trưởng khoa xem toàn bộ thiết bị; Trưởng bộ phận/Trưởng phòng ưu tiên thiết bị thuộc bộ phận/phòng; Staff xem danh mục thiết bị và báo cáo sự cố.',
  },
  {
    id: 'rooms',
    title: 'Cơ cấu Bộ phận & Phòng Chuyên môn (Departments & Rooms)',
    category: 'operations',
    dataSources: ['app_buckets.departments', 'app_buckets.rooms'],
    keyEntities: ['DepartmentUnit', 'ParaclinicalRoom'],
    businessRules: [
      '4 Bộ phận mặc định: Chẩn đoán hình ảnh (DEPT-CDHA), Xét nghiệm (DEPT-XN), Thăm dò chức năng (DEPT-TDCN), Hành chính Khoa (DEPT-HC).',
      'Mỗi Phòng có trưởng phòng, phó phòng, danh sách máy móc và nhân sự phụ trách.',
    ],
    rbacRules: 'Admin/Trưởng khoa quản lý toàn bộ; Trưởng bộ phận/Trưởng phòng quản lý phòng được phân công.',
  },
  {
    id: 'tasks',
    title: 'Công việc & Kế hoạch (Tasks & Action Items)',
    category: 'operations',
    dataSources: ['app_buckets.tasks'],
    keyEntities: ['TaskItem'],
    businessRules: [
      'Trạng thái chuẩn: "Chờ xử lý", "Đang thực hiện", "Đã hoàn thành", "Hủy".',
      'Mức độ ưu tiên: "Khẩn cấp", "Cao", "Trung bình", "Thấp". Công việc quá hạn là dueDate < hôm nay và chưa hoàn thành/hủy.',
    ],
    rbacRules: 'Admin/Trưởng khoa xem toàn bộ công việc; Quản lý bộ phận/phòng xem việc thuộc đơn vị; Staff xem việc của bản thân hoặc giao cho mình.',
  },
  {
    id: 'meetings',
    title: 'Họp Giao ban, Biên bản & Thông báo (Meetings & Announcements)',
    category: 'communication',
    dataSources: [
      'app_buckets.meeting_items',
      'app_buckets.meetings',
      'app_buckets.announcements',
      'app_buckets.messages',
      'app_buckets.channels',
    ],
    keyEntities: ['MeetingItem', 'WeeklyMeeting', 'DepartmentAnnouncement', 'ChatChannelMessage'],
    businessRules: [
      'Bao gồm lịch họp tuần, biên bản họp có AI tổng hợp và thông báo điều hành của khoa.',
    ],
    rbacRules: 'Thông báo chung toàn khoa áp dụng cho mọi tài khoản đã đăng nhập.',
  },
  {
    id: 'documents',
    title: 'Tài liệu, Quy trình SOP & Hồ sơ ISO 15189 (Documents & ISO Copilot)',
    category: 'quality_docs',
    dataSources: ['app_buckets.documents', 'his_file_blobs (nội dung file đính kèm trong PostgreSQL)'],
    keyEntities: ['DocumentItem', 'DocVersion', 'HisFileBlob'],
    businessRules: [
      'Lưu trữ metadata trong app_buckets.documents và nội dung nhị phân/văn bản thực tế trong bảng PostgreSQL his_file_blobs (qua serverFileId).',
      'Kiểm soát tài liệu hết hạn (expirationDate < hôm nay) và tuân thủ quy trình SOP nội bộ kết hợp tiêu chuẩn ISO 15189 / 1472.',
    ],
    rbacRules: 'Quy trình SOP & tài liệu chất lượng phổ biến chung theo quyền xem; tài liệu nhân sự mật được lọc.',
  },
  {
    id: 'training',
    title: 'Đào tạo, CME & Phát triển Nhân lực (Training Courses)',
    category: 'hr_attendance',
    dataSources: ['app_buckets.training_courses'],
    keyEntities: ['TrainingCourse'],
    businessRules: [
      'Theo dõi khóa học, số tiết CME, danh sách học viên tham gia và trạng thái hoàn thành.',
    ],
    rbacRules: 'Admin/Trưởng khoa/Trưởng bộ phận xem phạm vi đơn vị; Staff xem lịch sử đào tạo của bản thân.',
  },
  {
    id: 'telegram',
    title: 'Telegram Bot, Xác thực OTP 2 Bước & Cảnh báo Định kỳ (Telegram & Scheduled Alerts)',
    category: 'communication',
    dataSources: [
      'app_meta.telegram_config_v1',
      'app_meta.telegram_identity_bindings_v1',
      'app_meta.telegram_pairing_codes_v1',
      'app_meta.scheduled_alerts_rules_v1',
      'app_meta.scheduled_alert_history_v1',
    ],
    keyEntities: ['TelegramIdentityBinding', 'TelegramPairingCode', 'ScheduledAlertRule'],
    businessRules: [
      'Bảo mật xác thực 2 bước: Không cho phép tự nhận danh tính qua chat ("/nho tôi là...", "tôi là..."). Người dùng phải đăng nhập Web App -> tạo mã OTP ngắn hạn -> nhắn "/xacthuc <MÃ>" cho Bot.',
      'Người gửi Telegram chưa xác thực chỉ nhận được thông tin tổng hợp phi nhạy cảm hoặc hướng dẫn liên kết tài khoản.',
      'Trong nhóm chat Telegram (group/supergroup), Bot tự động ẩn dữ liệu nhạy cảm cá nhân (số phép năm chi tiết, hồ sơ riêng tư, nhật ký hệ thống).',
    ],
    rbacRules: 'Chỉ Admin cấu hình Bot Token, Webhook và xem toàn bộ danh sách liên kết; mọi user tự tạo mã OTP và quản lý liên kết Telegram của chính mình.',
  },
  {
    id: 'rbac_audit',
    title: 'Phân quyền 5 Tầng, Nhật ký Kiểm toán & Tích hợp (RBAC, Audit & Integrations)',
    category: 'system_admin',
    dataSources: [
      'app_buckets.users',
      'app_buckets.audit_logs',
      'app_buckets.integration_endpoints',
      'app_buckets.integration_payloads',
      'app_buckets.sync_history',
    ],
    keyEntities: ['EffectiveUserAccess', 'AuditLogItem', 'IntegrationEndpoint'],
    businessRules: [
      '5 tầng quản trị: admin -> department_head -> section_head -> room_head -> staff.',
      'Nhật ký kiểm toán (audit_logs) và cấu hình tích hợp kỹ thuật (integration_endpoints, API key/webhook) chỉ dành cho Admin.',
    ],
    rbacRules: 'Nghiêm ngặt: chỉ Admin mới truy xuất audit_logs và thông số kết nối tích hợp.',
  },
];

export function queryApplicationKnowledgeMap(topic?: string): {
  totalModules: number;
  matchedModules: AppModuleSpec[];
} {
  const clean = (topic || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .toLowerCase()
    .trim();

  if (!clean || clean === 'all' || clean === 'overview_all') {
    return {
      totalModules: CLS_APP_KNOWLEDGE_MAP.length,
      matchedModules: CLS_APP_KNOWLEDGE_MAP,
    };
  }

  const matched = CLS_APP_KNOWLEDGE_MAP.filter((mod) => {
    const haystack = [
      mod.id,
      mod.title,
      mod.category,
      ...mod.dataSources,
      ...mod.keyEntities,
      ...mod.businessRules,
    ]
      .join(' ')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .toLowerCase();
    return clean.split(/\s+/).some((tok) => tok.length >= 2 && haystack.includes(tok));
  });

  return {
    totalModules: CLS_APP_KNOWLEDGE_MAP.length,
    matchedModules: matched.length > 0 ? matched : CLS_APP_KNOWLEDGE_MAP,
  };
}
