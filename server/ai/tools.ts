import { Type, type FunctionDeclaration } from '@google/genai';
import { queryApplicationKnowledgeMap } from './appKnowledgeMap';
import { searchHospitalDocumentsAndBlobs } from './documentExtractor';
import {
  canActorViewEquipmentOrRoom,
  canActorViewStaffSensitiveRecord,
  canActorViewTask,
  extractArraysFromLiveContext,
  type AiActorScope,
} from './rbacFilter';
import { getOfficialAttendanceSnapshotForServer } from '../attendanceStore';
import { loadScheduledAlertHistoryFromDb } from '../postgresSync';
import { normalizeRbacText } from '../../src/utils/rbac';
import {
  buildDataFreshnessStamp,
  detectLeaveShiftConflicts,
  getTodayIsoVN,
  lookupOutOfScopeStaffName,
  resolveAuthorizedAnnualLeaveData,
} from './dataAccessLayer';
import crypto from 'crypto';

export interface PendingActionDraft {
  id: string;
  draftType: 'create_task' | 'create_announcement';
  title: string;
  summary: string;
  requiresConfirmation: true;
  status: 'pending' | 'confirmed' | 'cancelled';
  payload: Record<string, any>;
}

const COMMON_VI_SURNAMES_OR_NOISE = new Set([
  'nguyen',
  'tran',
  'le',
  'pham',
  'hoang',
  'huynh',
  'phan',
  'vu',
  'vo',
  'dang',
  'bui',
  'do',
  'ho',
  'ngo',
  'duong',
  'ly',
  'thi',
  'van',
  'minh',
  'anh',
  'duc',
  'thanh',
  'ngoc',
  'bao',
  'hoai',
  'bac',
  'si',
  'ktv',
  'dieu',
  'duong',
  'nhan',
  'vien',
  'truong',
  'phong',
  'khoa',
  'ngay',
  'thang',
  'nam',
  'phep',
  'cham',
  'cong',
  'bang',
  'nhieu',
  'con',
  'lai',
]);

export function foldViName(val?: string | null): string {
  return normalizeRbacText(val);
}

export interface VietnamesePersonMatchResult<T> {
  matched: T | null;
  candidates: T[];
  reason: 'exact_full_name' | 'phrase_suffix' | 'unique_given_name' | 'ambiguous' | 'none';
}

/**
 * Matches a full or partial Vietnamese name query (e.g. "Ánh Dương", "Số ngày phép của Ánh Dương",
 * "Nguyễn Văn Hải") accurately while avoiding false positives on single surnames/common middle names.
 */
export function matchVietnamesePersonQuery<
  T extends { fullName?: string; name?: string; userId?: string; id?: string }
>(query: string, list: T[]): VietnamesePersonMatchResult<T> {
  const qNorm = foldViName(query);
  if (!qNorm || !Array.isArray(list) || list.length === 0) {
    return { matched: null, candidates: [], reason: 'none' };
  }

  const enriched = list
    .map((item) => {
      const full = foldViName(item.fullName || item.name);
      const tokens = full ? full.split(/\s+/).filter(Boolean) : [];
      return { item, full, tokens };
    })
    .filter((x) => x.full.length > 0);

  // 1. Exact full name contained in query (longest full name first)
  const exactContained = enriched
    .filter((x) => {
      if (qNorm === x.full) return true;
      const escaped = x.full.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|\\s)${escaped}(?:$|\\s|[.,?!:;])`, 'i').test(qNorm);
    })
    .sort((a, b) => b.full.length - a.full.length);

  if (exactContained.length === 1) {
    return {
      matched: exactContained[0].item,
      candidates: [exactContained[0].item],
      reason: 'exact_full_name',
    };
  }
  if (exactContained.length > 1) {
    if (exactContained[0].full.length > exactContained[1].full.length) {
      return {
        matched: exactContained[0].item,
        candidates: [exactContained[0].item],
        reason: 'exact_full_name',
      };
    }
    return {
      matched: exactContained[0].item,
      candidates: exactContained.map((e) => e.item),
      reason: 'ambiguous',
    };
  }

  // 2. Multi-word phrase tail/contiguous match (e.g. "Ánh Dương" in "Nguyễn Ánh Dương")
  const phraseMatches: Array<{ item: T; score: number }> = [];
  for (const entry of enriched) {
    if (entry.tokens.length >= 2) {
      const last2 = entry.tokens.slice(-2).join(' ');
      const last3 = entry.tokens.length >= 3 ? entry.tokens.slice(-3).join(' ') : '';
      if (last3 && qNorm.includes(last3)) {
        phraseMatches.push({ item: entry.item, score: 300 });
        continue;
      }
      if (
        last2 &&
        new RegExp(`(?:^|\\s)${last2.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|\\s|[.,?!:;])`, 'i').test(qNorm)
      ) {
        phraseMatches.push({ item: entry.item, score: 200 });
        continue;
      }
      const firstLast = `${entry.tokens[0]} ${entry.tokens[entry.tokens.length - 1]}`;
      if (qNorm.includes(firstLast)) {
        phraseMatches.push({ item: entry.item, score: 120 });
      }
    }
  }

  if (phraseMatches.length > 0) {
    phraseMatches.sort((a, b) => b.score - a.score);
    const topScore = phraseMatches[0].score;
    const topItems = phraseMatches.filter((p) => p.score === topScore).map((p) => p.item);
    return {
      matched: topItems[0],
      candidates: topItems,
      reason: topItems.length === 1 ? 'phrase_suffix' : 'ambiguous',
    };
  }

  // 3. Unique last given name token ONLY when unambiguous and non-noise
  const qTokens = qNorm
    .replace(/[.,?!:;()[\]"']/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !COMMON_VI_SURNAMES_OR_NOISE.has(t));

  if (qTokens.length > 0) {
    const givenMatches: T[] = [];
    for (const entry of enriched) {
      const givenName = entry.tokens[entry.tokens.length - 1];
      if (!givenName || COMMON_VI_SURNAMES_OR_NOISE.has(givenName)) continue;
      if (qTokens.includes(givenName)) {
        givenMatches.push(entry.item);
      }
    }
    if (givenMatches.length === 1) {
      return {
        matched: givenMatches[0],
        candidates: givenMatches,
        reason: 'unique_given_name',
      };
    }
    if (givenMatches.length > 1 && qTokens.length <= 3) {
      return {
        matched: givenMatches[0],
        candidates: givenMatches,
        reason: 'ambiguous',
      };
    }
  }

  return { matched: null, candidates: [], reason: 'none' };
}

export const AI_FUNCTION_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'get_app_knowledge_map',
    description:
      'Tra cứu cấu trúc phân hệ, nguồn dữ liệu và quy tắc nghiệp vụ chính thức của hệ thống Hospital HIS - CLS WorkHub.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        topic: {
          type: Type.STRING,
          description:
            'Tên phân hệ hoặc từ khóa (ví dụ: attendance, leave, reports, equipment, staff, tasks, documents, telegram, rbac, hoặc all).',
        },
      },
    },
  },
  {
    name: 'query_service_volume_stats',
    description:
      'Truy xuất số liệu thực tế số ca dịch vụ kỹ thuật (Xét nghiệm, Siêu âm, X-Quang & CLVT, Nội soi, Điện tim & LHN), tách Bảo hiểm (BH) và Ngoài định mức/Dịch vụ (ND), so sánh ngày trước và lũy kế tháng.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        date: {
          type: Type.STRING,
          description: 'Ngày cần xem định dạng YYYY-MM-DD hoặc DD/MM/YYYY (bỏ trống để lấy ngày có dữ liệu gần nhất).',
        },
        department: {
          type: Type.STRING,
          description: 'Lọc theo bộ phận/nhóm dịch vụ nếu người dùng chỉ định (vd: Xét nghiệm, Siêu âm, CLVT, Nội soi).',
        },
      },
    },
  },
  {
    name: 'query_attendance_and_leave',
    description:
      'Tra cứu dữ liệu phép năm (Quỹ phép, Đã nghỉ cả ngày/nửa ngày, Chờ duyệt, Còn lại khớp Web UI), chi tiết các tháng trong bảng chấm công, và lịch đăng ký nghỉ phép theo khoảng ngày hoặc theo nhân sự. Luôn tự động lọc theo quyền RBAC của người hỏi.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        personQuery: {
          type: Type.STRING,
          description:
            'Họ tên đầy đủ hoặc một phần tên nhân sự (vd: "Nguyễn Ánh Dương" hoặc "Ánh Dương"). Bỏ trống nếu hỏi tổng hợp lịch nghỉ theo thời gian hoặc chính mình.',
        },
        startDate: {
          type: Type.STRING,
          description: 'Ngày bắt đầu khoảng thời gian cần lọc lịch nghỉ (YYYY-MM-DD), nếu hỏi theo tuần/tháng/ngày cụ thể.',
        },
        endDate: {
          type: Type.STRING,
          description: 'Ngày kết thúc khoảng thời gian cần lọc lịch nghỉ (YYYY-MM-DD).',
        },
        onlyPendingLeaves: {
          type: Type.BOOLEAN,
          description: 'Đặt true nếu chỉ muốn lọc các đơn xin nghỉ đang Chờ duyệt.',
        },
        timesheetOnly: {
          type: Type.BOOLEAN,
          description: 'Đặt true nếu người dùng yêu cầu chỉ kiểm tra trong các bảng chấm công chính thức.',
        },
        month: {
          type: Type.NUMBER,
          description: 'Tháng cụ thể (1..12) nếu người dùng hỏi tháng riêng lẻ.',
        },
        year: {
          type: Type.NUMBER,
          description: 'Năm cần tra cứu (ví dụ 2025, 2026).',
        },
        department: {
          type: Type.STRING,
          description: 'Lọc và tổng hợp theo bộ phận/phòng (vd: Xét nghiệm, CĐHA, Siêu âm).',
        },
        sortBy: {
          type: Type.STRING,
          description: 'Sắp xếp danh sách: remaining_desc | used_desc | name_asc.',
        },
      },
    },
  },
  {
    name: 'query_staff_and_hr_profile',
    description:
      'Tra cứu thông tin nhân sự, chức danh, bộ phận/phòng phụ trách, trạng thái làm việc (Đang làm việc / Nghỉ không lương / Đã nghỉ việc), chứng chỉ hành nghề/ATBX.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        personQuery: {
          type: Type.STRING,
          description: 'Họ tên nhân sự cần tra cứu (nếu có).',
        },
        department: {
          type: Type.STRING,
          description: 'Lọc theo bộ phận hoặc phòng.',
        },
      },
    },
  },
  {
    name: 'query_schedules_and_shifts',
    description:
      'Tra cứu lịch trực chuyên môn, phân công phòng/máy hôm nay hoặc theo ngày, kết hợp đối chiếu nhân sự đang nghỉ phép.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        date: {
          type: Type.STRING,
          description: 'Ngày cần kiểm tra YYYY-MM-DD (mặc định là hôm nay).',
        },
        personQuery: {
          type: Type.STRING,
          description: 'Lọc lịch trực theo tên nhân sự.',
        },
      },
    },
  },
  {
    name: 'query_equipment_and_maintenance',
    description:
      'Tra cứu trạng thái máy móc/thiết bị y tế, hạn kiểm định ATBX, hiệu chuẩn ISO, giấy phép hoạt động, sự cố hỏng hóc và nhật ký bảo trì/sửa chữa.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        equipmentQuery: {
          type: Type.STRING,
          description: 'Tên máy, mã máy hoặc phòng đặt máy.',
        },
        onlyIssuesOrExpiring: {
          type: Type.BOOLEAN,
          description: 'Chỉ trả về máy đang sự cố, cần bảo trì hoặc sắp hết hạn.',
        },
      },
    },
  },
  {
    name: 'query_tasks_and_meetings',
    description:
      'Tra cứu danh sách công việc đang mở/quá hạn, lịch họp giao ban, biên bản họp và thông báo của khoa.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        personQuery: {
          type: Type.STRING,
          description: 'Tên người phụ trách công việc (nếu lọc).',
        },
        includeAnnouncements: {
          type: Type.BOOLEAN,
          description: 'Bao gồm thông báo và lịch họp mới nhất.',
        },
      },
    },
  },
  {
    name: 'search_documents_and_sops',
    description:
      'Tìm kiếm tài liệu, quy trình SOP, hồ sơ ISO và ĐỌC trích đoạn nội dung thực tế từ tệp đính kèm (PDF, DOCX, XLSX, TXT) lưu trong PostgreSQL.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'Từ khóa tìm kiếm quy trình SOP hoặc nội dung tài liệu.',
        },
        docType: {
          type: Type.STRING,
          description: 'Loại tài liệu (vd: Quy trình SOP, Báo cáo ISO, Phiếu kiểm chuẩn).',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_system_alerts_and_audit',
    description:
      'Tra cứu lịch sử cảnh báo Telegram tự động, trạng thái đồng bộ và nhật ký kiểm toán hệ thống (nhật ký kiểm toán chỉ dành cho Admin).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        includeAuditLogs: {
          type: Type.BOOLEAN,
          description: 'Yêu cầu đọc nhật ký kiểm toán hệ thống (chỉ Admin được phép).',
        },
      },
    },
  },
  {
    name: 'check_schedule_conflicts',
    description:
      'Phát hiện xung đột giữa lịch trực/phân công công việc với đơn đăng ký nghỉ phép của nhân sự trong phạm vi quyền RBAC.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        startDate: {
          type: Type.STRING,
          description: 'Ngày bắt đầu kiểm tra YYYY-MM-DD (mặc định là hôm nay).',
        },
        endDate: {
          type: Type.STRING,
          description: 'Ngày kết thúc kiểm tra YYYY-MM-DD.',
        },
      },
    },
  },
  {
    name: 'prepare_task_draft',
    description:
      'Tạo BẢN NHÁP công việc mới chờ người dùng xác nhận trên giao diện (KHÔNG tự ý ghi dữ liệu vào hệ thống).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING, description: 'Tiêu đề công việc cần tạo.' },
        description: { type: Type.STRING, description: 'Mô tả chi tiết.' },
        dueDate: { type: Type.STRING, description: 'Ngày hạn YYYY-MM-DD.' },
        priority: { type: Type.STRING, description: 'Thấp | Trung bình | Cao | Khẩn cấp.' },
        assignee: { type: Type.STRING, description: 'Tên người phụ trách dự kiến.' },
        taskType: { type: Type.STRING, description: 'Loại công việc.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'prepare_announcement_draft',
    description:
      'Tạo BẢN NHÁP thông báo khoa chờ cấp Quản lý/Admin xác nhận trước khi phát hành (KHÔNG tự ý gửi).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING, description: 'Tiêu đề thông báo.' },
        content: { type: Type.STRING, description: 'Nội dung thông báo.' },
        category: { type: Type.STRING, description: 'Toàn khoa | Nhóm | Thông báo khẩn | Lịch họp | Đổi lịch trực | Công việc.' },
        isUrgent: { type: Type.BOOLEAN, description: 'Đánh dấu khẩn nếu cần.' },
      },
      required: ['title', 'content'],
    },
  },
];

export async function executeAiToolCall(
  toolName: string,
  rawArgs: Record<string, any> | undefined,
  scope: AiActorScope,
  filteredContext: Record<string, any>
): Promise<Record<string, unknown>> {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const { rooms, departments, staffProfiles, equipment, tasks, shifts, documents } =
    extractArraysFromLiveContext(filteredContext);

  try {
    switch (toolName) {
      case 'get_app_knowledge_map': {
        return queryApplicationKnowledgeMap(String(args.topic || ''));
      }

      case 'query_service_volume_stats': {
        const cr = filteredContext.caseReports || {};
        const recentDays: any[] = Array.isArray(cr.recentRecordedDays) ? cr.recentRecordedDays : [];
        const dateArg = String(args.date || '').trim();
        let targetDay = cr.latestRecordedDay || recentDays[0] || null;
        if (dateArg) {
          const found = recentDays.find(
            (d) => d.dateIso === dateArg || d.dateLabel === dateArg || String(d.dateLabel || '').startsWith(dateArg)
          );
          if (found) targetDay = found;
        }
        const deptFilter = foldViName(args.department);
        const byCategory = Array.isArray(targetDay?.byCategory) ? targetDay.byCategory : [];
        const matchedCategories = deptFilter
          ? byCategory.filter((g: any) => foldViName(g.category || g.name).includes(deptFilter))
          : byCategory;

        return {
          latestReportDate: targetDay?.dateLabel || null,
          latestDateIso: targetDay?.dateIso || null,
          totalCasesLatestDay: targetDay?.totalCases || 0,
          bhLatestDay: targetDay?.bhytCases || 0,
          ndLatestDay: targetDay?.nhanDanCases || 0,
          previousDayTotal: cr.previousRecordedDay?.totalCases ?? null,
          byCategory: matchedCategories,
          monthlyTotals: (cr.monthlyTotals || []).slice(0, 12),
          source: 'Dữ liệu Báo cáo Dịch vụ Kỹ thuật (app_report_archives / PostgreSQL)',
        };
      }

      case 'query_attendance_and_leave': {
        if (scope.isUnverifiedTelegram) {
          return {
            denied: true,
            restrictedByAuth: true,
            reason:
              'Tài khoản Telegram chưa xác thực danh tính (/xacthuc). Không được phép truy xuất lịch nghỉ, chấm công và phép năm.',
          };
        }
        if (scope.isGroupChat) {
          return {
            denied: true,
            groupPrivacyMode: true,
            reason:
              'Đang ở trong nhóm chat Telegram: ẩn danh sách nghỉ phép, số dư phép năm và hồ sơ cá nhân từng người để bảo mật.',
          };
        }

        const resolved = await resolveAuthorizedAnnualLeaveData({
          filteredContext,
          scope,
          year: args.year ? Number(args.year) : undefined,
          month: args.month ? Number(args.month) : undefined,
          department: args.department ? String(args.department) : undefined,
          sortBy:
            args.sortBy === 'remaining_desc' || args.sortBy === 'used_desc' || args.sortBy === 'name_asc'
              ? args.sortBy
              : undefined,
        });
        const employees: any[] = resolved.employees;
        const visibleLeaves: any[] = Array.isArray(filteredContext.staff?.leaveRequests)
          ? filteredContext.staff.leaveRequests
          : Array.isArray(filteredContext.leaveRequests)
          ? filteredContext.leaveRequests
          : [];
        const personQuery = String(args.personQuery || '').trim();
        const timesheetOnly = Boolean(args.timesheetOnly);
        const requestedMonth = Number(args.month || 0);
        const startDate = String(args.startDate || '').trim().slice(0, 10);
        const endDate = (String(args.endDate || '').trim().slice(0, 10)) || startDate;
        const onlyPendingLeaves = Boolean(args.onlyPendingLeaves);

        const matchesDateWindow = (l: any): boolean => {
          if (!startDate) return true;
          if (Array.isArray(l?.dates) && l.dates.length > 0) {
            return l.dates.some((d: any) => {
              const iso = String(d?.date || '').slice(0, 10);
              return iso >= startDate && iso <= endDate;
            });
          }
          const s = String(l?.startDate || '').slice(0, 10);
          const e = String(l?.endDate || s).slice(0, 10);
          return Boolean(s && s <= endDate && e >= startDate);
        };

        const filteredWindowLeaves = visibleLeaves
          .filter(matchesDateWindow)
          .filter((l: any) =>
            onlyPendingLeaves ? foldViName(l?.status).includes('cho') : true
          )
          .slice(0, 40);

        if (!personQuery) {
          const selfMatch =
            scope.linkedStaffUserId || scope.userId
              ? employees.find(
                  (e) => e.userId === scope.linkedStaffUserId || e.userId === scope.userId
                )
              : undefined;
          return {
            year: resolved.year,
            month: resolved.month,
            retrievedAtVN: resolved.retrievedAtVN,
            sourceNote: resolved.sourceNote,
            scopeTier: scope.tier,
            isDepartmentWideScope: scope.isDepartmentWide,
            scopeNote: scope.isDepartmentWide
              ? 'Toàn khoa'
              : `Chỉ trong phạm vi quyền hạn (${scope.scopeLabel}), không bao gồm nhân sự ngoài phạm vi`,
            periodStatuses: resolved.periodStatuses,
            departmentStats: resolved.departmentStats,
            selfSummary: selfMatch || null,
            leaveWindowFilter: startDate ? { startDate, endDate } : undefined,
            leaveRequestsInWindowCount: filteredWindowLeaves.length,
            leaveRequestsInWindow: filteredWindowLeaves,
            accessibleEmployeeCount: employees.length,
            employeesPreview: employees.slice(0, 25).map((e) => ({
              userId: e.userId,
              fullName: e.fullName,
              unitLabel: e.unitLabel,
              totalLeaveQuota: e.totalLeaveQuota ?? e.quota?.totalAvailable,
              annualLeaveUsed: e.annualLeaveUsed ?? e.officialTimesheet?.annualLeaveUsed,
              annualLeaveFullDays: e.annualLeaveFullDays ?? e.officialTimesheet?.fullDays,
              annualLeaveHalfDays: e.annualLeaveHalfDays ?? e.officialTimesheet?.halfDays,
              pendingAnnualLeaveDays:
                e.pendingAnnualLeaveDays ?? e.registeredLeaveSummary?.pendingAnnualDays ?? 0,
              annualLeaveRemaining: e.annualLeaveRemaining ?? e.remainingByTimesheet,
              timesheetOnlyAnnualLeaveUsed:
                e.timesheetOnlyAnnualLeaveUsed ?? e.officialTimesheet?.annualLeaveUsed,
            })),
          };
        }

        const matchAccessible = matchVietnamesePersonQuery(personQuery, employees);
        if (!matchAccessible.matched) {
          const existsOutOfScope = await lookupOutOfScopeStaffName(personQuery);
          if (existsOutOfScope) {
            return {
              denied: true,
              reason: `Bạn đang ở vai trò ${scope.tierLabel} (${scope.scopeLabel}), không có quyền xem số liệu chấm công/phép năm chi tiết của nhân sự ngoài phạm vi quản lý.`,
            };
          }
          return {
            found: false,
            note: `Không tìm thấy nhân sự khớp "${personQuery}" trong dữ liệu chấm công và hồ sơ khoa.`,
          };
        }

        const target = matchAccessible.matched;
        const officialSnap = await getOfficialAttendanceSnapshotForServer(resolved.year).catch(() => null);
        let monthlyUsage = target.monthlyUsage || {};
        if (requestedMonth >= 1 && requestedMonth <= 12 && monthlyUsage[requestedMonth]) {
          monthlyUsage = { [requestedMonth]: monthlyUsage[requestedMonth] };
        }

        const totalAvailable = target.totalLeaveQuota ?? target.quota?.totalAvailable ?? 0;
        const actualTaken = target.annualLeaveUsed ?? target.officialTimesheet?.annualLeaveUsed ?? 0;
        const fullDays = target.annualLeaveFullDays ?? target.officialTimesheet?.fullDays ?? 0;
        const halfDays = target.annualLeaveHalfDays ?? target.officialTimesheet?.halfDays ?? 0;
        const pendingDays =
          target.pendingAnnualLeaveDays ?? target.registeredLeaveSummary?.pendingAnnualDays ?? 0;
        const remaining = target.annualLeaveRemaining ?? target.remainingByTimesheet ?? 0;
        const tsOnly =
          target.timesheetOnlyAnnualLeaveUsed ?? target.officialTimesheet?.annualLeaveUsed ?? 0;

        return {
          found: true,
          timesheetOnlyRequested: timesheetOnly,
          year: resolved.year,
          retrievedAtVN: resolved.retrievedAtVN,
          sourceNote: resolved.sourceNote,
          periodStatuses: resolved.periodStatuses,
          employee: {
            userId: target.userId,
            fullName: target.fullName,
            unitLabel: target.unitLabel,
            workStatus: target.workStatus || 'Đang làm việc',
            totalLeaveQuota: totalAvailable,
            quotaBreakdown: target.quota,
            annualLeaveUsed: actualTaken,
            annualLeaveFullDays: fullDays,
            annualLeaveHalfDays: halfDays,
            annualLeaveUiLabel: `${actualTaken} (${fullDays}c/${halfDays}n)`,
            pendingAnnualLeaveDays: pendingDays,
            annualLeaveRemaining: remaining,
            deduplicatedOverlapCount: target.deduplicatedOverlapCount ?? 0,
            timesheetOnlyAnnualLeaveUsed: tsOnly,
            timesheetMonthsWithData: target.timesheetMonthsWithData || [],
            officialTimesheet: target.officialTimesheet,
            monthlyUsage,
            reconciliationItems: (target.reconciliationItems || []).slice(0, 30),
            noteOnDataDifference:
              tsOnly !== actualTaken
                ? `Trên các bảng chấm công tháng mới ghi nhận ${tsOnly} ngày phép năm; tổng thực tế toàn hệ thống trên Web UI là ${actualTaken} (${fullDays}c/${halfDays}n) do bao gồm đơn nghỉ phép năm đã duyệt chưa nhập vào bảng công và/hoặc điều chỉnh tay.`
                : undefined,
          },
          officialSnapshotAvailable: Boolean(officialSnap),
        };
      }

      case 'query_staff_and_hr_profile': {
        if (scope.isUnverifiedTelegram) {
          return {
            denied: true,
            reason: 'Cần liên kết tài khoản qua /xacthuc trước khi tra cứu hồ sơ nhân sự.',
          };
        }
        const personQuery = String(args.personQuery || '').trim();
        const deptFilter = foldViName(args.department);

        if (personQuery) {
          const match = matchVietnamesePersonQuery(personQuery, staffProfiles);
          if (!match.matched) {
            return { found: false, note: `Không tìm thấy nhân sự khớp "${personQuery}".` };
          }
          const sp = match.matched;
          const canSensitive = canActorViewStaffSensitiveRecord(scope, sp, rooms);
          return {
            found: true,
            sensitiveAllowed: canSensitive,
            staff: canSensitive
              ? sp
              : {
                  fullName: sp.fullName,
                  title: sp.title,
                  departmentSection: sp.departmentSection,
                  room: sp.room,
                  currentStatus: sp.currentStatus,
                  note: 'Thông tin cá nhân & chứng chỉ chi tiết được ẩn theo phân quyền RBAC.',
                },
          };
        }

        const filtered = staffProfiles
          .filter((p) => {
            if (!deptFilter) return true;
            return (
              foldViName(p.departmentSection).includes(deptFilter) ||
              foldViName(p.room).includes(deptFilter)
            );
          })
          .map((p) => ({
            userId: p.userId,
            fullName: p.fullName,
            title: p.title,
            departmentSection: p.departmentSection,
            room: p.room,
            currentStatus: p.currentStatus,
          }));

        return {
          totalMatched: filtered.length,
          staff: filtered.slice(0, 45),
        };
      }

      case 'query_schedules_and_shifts': {
        if (scope.isUnverifiedTelegram) {
          return {
            denied: true,
            reason: 'Cần xác thực tài khoản Telegram (/xacthuc) để xem phân công lịch trực chi tiết.',
          };
        }
        const targetDate = String(args.date || '').trim() || new Date().toISOString().slice(0, 10);
        const personQuery = foldViName(args.personQuery);

        const dayShifts = shifts.filter((s) => {
          if (targetDate && s.date && s.date !== targetDate) return false;
          if (personQuery) {
            const name = foldViName(s.assignedUserName || s.userName);
            if (!name.includes(personQuery)) return false;
          }
          return true;
        });

        return {
          date: targetDate,
          shiftCount: dayShifts.length,
          shifts: dayShifts.slice(0, 35),
          weeklyRoster: filteredContext.weeklyRoster || null,
          onLeaveTodayCount: filteredContext.attendanceIntelligence?.onLeaveTodayCount || 0,
        };
      }

      case 'query_equipment_and_maintenance': {
        if (scope.isUnverifiedTelegram) {
          return {
            aggregateOnly: true,
            totalEquipment: equipment.length,
            note: 'Tài khoản Telegram chưa xác thực: chỉ xem số lượng tổng hợp.',
          };
        }
        const accessibleEq = equipment.filter((eq: any) =>
          canActorViewEquipmentOrRoom(scope, eq, rooms, departments)
        );
        const q = foldViName(args.equipmentQuery);
        const onlyIssues = Boolean(args.onlyIssuesOrExpiring);

        const filtered = accessibleEq.filter((eq) => {
          if (q) {
            const hay = foldViName(`${eq.code} ${eq.name} ${eq.room} ${eq.category} ${eq.model}`);
            if (!hay.includes(q)) return false;
          }
          if (onlyIssues) {
            if (eq.status && eq.status !== 'Hoạt động tốt') return true;
            if (eq.isLockedOut) return true;
            return false;
          }
          return true;
        });

        return {
          scopeLabel: scope.scopeLabel,
          totalMatched: filtered.length,
          equipment: filtered.slice(0, 25),
        };
      }

      case 'query_tasks_and_meetings': {
        if (scope.isUnverifiedTelegram) {
          return {
            denied: true,
            reason: 'Cần xác thực tài khoản Telegram (/xacthuc) để xem danh sách công việc.',
          };
        }
        const accessibleTasks = tasks.filter((t: any) => canActorViewTask(scope, t, rooms));
        const personQuery = foldViName(args.personQuery);
        const filteredTasks = personQuery
          ? accessibleTasks.filter((t) =>
              foldViName(`${t.assignee} ${t.creator} ${t.creatorName}`).includes(personQuery)
            )
          : accessibleTasks;

        return {
          totalTasks: filteredTasks.length,
          openTasks: filteredTasks
            .filter((t) => t.status !== 'Đã hoàn thành' && t.status !== 'Hủy')
            .slice(0, 20),
          meetings: args.includeAnnouncements ? filteredContext.meetings?.items?.slice(0, 10) : undefined,
          announcements: args.includeAnnouncements
            ? filteredContext.meetings?.recentAnnouncements?.slice(0, 10)
            : undefined,
        };
      }

      case 'search_documents_and_sops': {
        const matches = await searchHospitalDocumentsAndBlobs(String(args.query || ''), documents, {
          docType: args.docType ? String(args.docType) : undefined,
          limit: 8,
        });
        return {
          totalMatches: matches.length,
          matches,
        };
      }

      case 'get_system_alerts_and_audit': {
        if (args.includeAuditLogs && !scope.isSystemAdmin) {
          return {
            denied: true,
            reason:
              'Nhật ký kiểm toán hệ thống (Audit Logs) và thông số tích hợp kỹ thuật chỉ dành cho Quản trị viên (Admin).',
          };
        }
        const alertHistory = await loadScheduledAlertHistoryFromDb(15).catch(() => []);
        const auditLogs = scope.isSystemAdmin
          ? filteredContext.auditAndNotifications?.recentAuditLogs || filteredContext.auditLogs || []
          : undefined;
        return {
          recentScheduledAlerts: alertHistory.slice(0, 10),
          auditLogs: Array.isArray(auditLogs) ? auditLogs.slice(0, 25) : undefined,
        };
      }

      case 'check_schedule_conflicts': {
        if (scope.isUnverifiedTelegram || scope.isGroupChat) {
          return {
            denied: true,
            reason: 'Cần xác thực tài khoản và trò chuyện riêng tư để kiểm tra xung đột lịch trực & nghỉ phép.',
          };
        }
        const todayIso = getTodayIsoVN();
        const startDate = String(args.startDate || '').trim().slice(0, 10) || todayIso;
        const endDate = String(args.endDate || '').trim().slice(0, 10) || '2099-12-31';
        const conflicts = detectLeaveShiftConflicts({
          filteredContext,
          scope,
          startDate,
          endDate,
        });
        const stamp = buildDataFreshnessStamp(filteredContext, false);
        return {
          startDate,
          endDate,
          retrievedAtVN: stamp.retrievedAtVN,
          conflictCount: conflicts.length,
          conflicts: conflicts.slice(0, 30),
        };
      }

      case 'prepare_task_draft': {
        if (scope.isUnverifiedTelegram) {
          return {
            denied: true,
            reason: 'Cần xác thực tài khoản trước khi tạo bản nháp công việc.',
          };
        }
        const title = String(args.title || '').trim().slice(0, 180);
        if (!title) {
          return { error: 'Thiếu tiêu đề công việc để tạo bản nháp.' };
        }
        const todayIso = getTodayIsoVN();
        const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(args.dueDate || '').trim().slice(0, 10))
          ? String(args.dueDate).trim().slice(0, 10)
          : todayIso;
        const priority = ['Thấp', 'Trung bình', 'Cao', 'Khẩn cấp'].includes(String(args.priority || ''))
          ? String(args.priority)
          : 'Trung bình';
        const draft: PendingActionDraft = {
          id: `draft-task-${crypto.randomUUID().slice(0, 8)}`,
          draftType: 'create_task',
          title,
          summary: `Bản nháp công việc hạn ${dueDate} · Ưu tiên: ${priority}`,
          requiresConfirmation: true,
          status: 'pending',
          payload: {
            title,
            description: String(args.description || '').trim().slice(0, 1000),
            dueDate,
            priority,
            assignee: String(args.assignee || scope.userName || '').trim().slice(0, 120),
            taskType: String(args.taskType || 'Hành chính').trim().slice(0, 60),
          },
        };
        return {
          requiresConfirmation: true,
          persisted: false,
          draft,
          note: 'Đã tạo bản nháp công việc chờ người dùng xác nhận trên giao diện trước khi lưu.',
        };
      }

      case 'prepare_announcement_draft': {
        if (scope.isUnverifiedTelegram) {
          return {
            denied: true,
            reason: 'Cần xác thực tài khoản trước khi soạn thảo thông báo.',
          };
        }
        if (!scope.isDepartmentWide && scope.tier === 'staff') {
          return {
            denied: true,
            reason: 'Chỉ Quản trị viên hoặc cấp Quản lý mới có quyền phát hành thông báo khoa.',
          };
        }
        const title = String(args.title || '').trim().slice(0, 180);
        const content = String(args.content || '').trim().slice(0, 1200);
        if (!title || !content) {
          return { error: 'Thiếu tiêu đề hoặc nội dung thông báo để tạo bản nháp.' };
        }
        const draft: PendingActionDraft = {
          id: `draft-ann-${crypto.randomUUID().slice(0, 8)}`,
          draftType: 'create_announcement',
          title,
          summary: `${args.isUrgent ? '[Khẩn] ' : ''}Bản nháp thông báo chờ xác nhận phát hành`,
          requiresConfirmation: true,
          status: 'pending',
          payload: {
            title,
            content,
            category: String(args.category || 'Toàn khoa').trim().slice(0, 60),
            isUrgent: Boolean(args.isUrgent),
          },
        };
        return {
          requiresConfirmation: true,
          persisted: false,
          draft,
          note: 'Đã tạo bản nháp thông báo chờ cấp Quản lý/Admin xác nhận trước khi phát hành.',
        };
      }

      default:
        return { error: `Unknown tool: ${toolName}` };
    }
  } catch (err: any) {
    return {
      error: `Tool execution failed (${toolName}): ${err?.message || String(err)}`,
    };
  }
}
