import React, { useState, useEffect, useMemo } from 'react';
import { 
  Users, Calendar, Clock, FileText, CheckCircle2, Plus, ArrowRight, 
  Send, ListTodo, AlertCircle, Bookmark, MessageSquare, X, Edit3,
  Trash2, Sparkles, Copy, Check, Download, RefreshCw, BarChart3
} from 'lucide-react';
import { storageService } from '../../services/storageService';
import { aiService } from '../../services/aiService';
import { reportArchiveService, type ArchivedCaseReportItem } from '../../services/reportArchiveService';
import {
  AIDetailedMeetingMinutesReport,
  MeetingItem,
  MeetingMinutes,
  MeetingActionItem,
  TaskItem,
  StaffProfile,
  User
} from '../../types/hospital';
import { filterActiveStaffProfiles } from '../../utils/staffStatus';
import { formatDateVN, getTodayISODateVN } from '../../utils/dateUtils';
import { findDepartmentIdByName, findStaffOrUserIdByName } from '../../utils/entityLinking';
import { normalizeRbacText } from '../../utils/rbac';
import {
  aggregateTechniqueStatsForPlan,
  detectMeetingReportPlan,
  makeYearMonthKey,
  type MeetingTechniqueStatsBundle
} from '../../utils/meetingReportStats';
import { SearchableCombobox, ComboboxOption } from '../common/SearchableCombobox';

interface MeetingManagementViewProps {
  onShowToast?: (title: string, message: string, type: 'success' | 'error' | 'warning' | 'info') => void;
}

const MEETING_CATEGORIES: MeetingItem['category'][] = [
  'Giao ban khoa',
  'Hội chẩn ca khó',
  'Hội đồng ISO',
  'Họp chuyên môn',
  'Khác',
];

const MEETING_STATUSES: MeetingItem['status'][] = [
  'Sắp diễn ra',
  'Đang diễn ra',
  'Đã hoàn thành',
  'Hủy',
];

const getStaffLinkedUser = (staff: StaffProfile, users: User[]): User | undefined => {
  const staffId = (staff.userId || '').trim();
  if (staffId) {
    const byId = users.find((u) => u.linkedStaffUserId === staffId || u.id === staffId);
    if (byId) return byId;
  }
  const staffNameNorm = normalizeRbacText(staff.fullName);
  return staffNameNorm
    ? users.find((u) => normalizeRbacText(u.name) === staffNameNorm)
    : undefined;
};

const getNormalizedLeadershipTitles = (staff: StaffProfile, linkedUser?: User): string[] =>
  [
    staff.title,
    linkedUser?.title,
    staff.statusHistory?.[0]?.positionOrTitle,
  ]
    .map((val) => normalizeRbacText(val))
    .filter(Boolean);

const isPrimaryDepartmentHead = (staff: StaffProfile, linkedUser?: User): boolean => {
  const titles = getNormalizedLeadershipTitles(staff, linkedUser);
  return titles.some(
    (t) =>
      t.includes('truong khoa') &&
      !t.includes('pho truong khoa') &&
      !t.includes('pho khoa')
  );
};

const isDeputyDepartmentHead = (staff: StaffProfile, linkedUser?: User): boolean => {
  const titles = getNormalizedLeadershipTitles(staff, linkedUser);
  return titles.some((t) => t.includes('pho truong khoa') || t.includes('pho khoa'));
};

const isHeadNurseOrChiefTech = (staff: StaffProfile, linkedUser?: User): boolean => {
  const titles = getNormalizedLeadershipTitles(staff, linkedUser);
  return titles.some(
    (t) =>
      t.includes('dieu duong truong') ||
      t.includes('ktv truong') ||
      t.includes('ky thuat vien truong') ||
      /\bddt\b/.test(t) ||
      /\bktvt\b/.test(t)
  );
};

const resolveDefaultMeetingLeadership = (
  staffProfiles: StaffProfile[],
  users: User[],
  fallbackName: string
): { chairperson: string; secretary: string } => {
  const enriched = staffProfiles.map((staff) => ({
    staff,
    linkedUser: getStaffLinkedUser(staff, users),
  }));

  const chairpersonEntry =
    enriched.find(({ staff, linkedUser }) => isPrimaryDepartmentHead(staff, linkedUser)) ||
    enriched.find(
      ({ staff, linkedUser }) =>
        (staff.managementLevel === 'department_head' ||
          linkedUser?.managementLevel === 'department_head') &&
        !isDeputyDepartmentHead(staff, linkedUser)
    ) ||
    enriched.find(({ staff, linkedUser }) => isDeputyDepartmentHead(staff, linkedUser));

  const chairperson = chairpersonEntry?.staff.fullName || staffProfiles[0]?.fullName || fallbackName;

  const secretaryCandidates = enriched.filter(({ staff, linkedUser }) =>
    isHeadNurseOrChiefTech(staff, linkedUser)
  );
  const secretaryEntry =
    secretaryCandidates.find(({ staff }) => staff.fullName !== chairperson) ||
    secretaryCandidates[0];

  const secretary = secretaryEntry?.staff.fullName || fallbackName;

  return { chairperson, secretary };
};

const parseMeetingDateParts = (
  rawDate?: string
): { dd: string; mm: string; yyyy: string; formatted: string } => {
  const formatted = formatDateVN(rawDate || getTodayISODateVN(), '');
  const vnMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(formatted);
  if (vnMatch) {
    const dd = vnMatch[1].padStart(2, '0');
    const mm = vnMatch[2].padStart(2, '0');
    const yyyy = vnMatch[3];
    return { dd, mm, yyyy, formatted: `${dd}/${mm}/${yyyy}` };
  }
  const [yyyy, mm, dd] = getTodayISODateVN().split('-');
  return { dd, mm, yyyy, formatted: `${dd}/${mm}/${yyyy}` };
};

const cleanMinuteItemPrefix = (raw: string): string =>
  String(raw || '')
    .replace(/^[\s•●▪◦\-–—*]+/u, '')
    .replace(/\s+/g, ' ')
    .trim();

const splitDiscussionTopic = (text: string): { topic: string; body: string } => {
  const cleaned = cleanMinuteItemPrefix(text);
  const colonIdx = cleaned.indexOf(':');
  if (colonIdx >= 4 && colonIdx <= 75) {
    const beforeColon = cleaned.slice(0, colonIdx);
    const afterColon = cleaned.slice(colonIdx + 1).trim();
    if (
      afterColon &&
      !beforeColon.toLowerCase().includes('http') &&
      !/\d$/.test(beforeColon)
    ) {
      return {
        topic: `${beforeColon.trim()}:`,
        body: afterColon,
      };
    }
  }
  return { topic: '', body: cleaned };
};

const resolveMeetingSignerInfo = (
  name: string,
  staffProfiles: StaffProfile[],
  users: User[],
  roleKind: 'chair' | 'secretary'
): { roleHeading: string; inlineTitle: string } => {
  const targetNorm = normalizeRbacText(name);
  const matchedStaff = targetNorm
    ? staffProfiles.find((s) => normalizeRbacText(s.fullName) === targetNorm)
    : undefined;
  const linkedUser = matchedStaff ? getStaffLinkedUser(matchedStaff, users) : undefined;
  const fallbackUser =
    linkedUser ||
    (targetNorm ? users.find((u) => normalizeRbacText(u.name) === targetNorm) : undefined);

  const rawTitleCandidates = [
    matchedStaff?.title,
    fallbackUser?.title,
    matchedStaff?.statusHistory?.[0]?.positionOrTitle,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v && normalizeRbacText(v) !== 'quan tri vien he thong');

  if (roleKind === 'chair') {
    if (matchedStaff && isPrimaryDepartmentHead(matchedStaff, fallbackUser)) {
      return {
        roleHeading: 'TRƯỞNG KHOA CẬN LÂM SÀNG',
        inlineTitle: 'Trưởng Khoa Cận Lâm Sàng',
      };
    }
    if (matchedStaff && isDeputyDepartmentHead(matchedStaff, fallbackUser)) {
      return {
        roleHeading: 'PHÓ TRƯỞNG KHOA CẬN LÂM SÀNG',
        inlineTitle: 'Phó Trưởng Khoa Cận Lâm Sàng',
      };
    }
    const cleanTitle = rawTitleCandidates[0] || '';
    return {
      roleHeading: cleanTitle ? cleanTitle.toUpperCase() : '',
      inlineTitle: cleanTitle || 'Chủ trì cuộc họp',
    };
  }

  const secretaryTitle = rawTitleCandidates[0] || '';
  return {
    roleHeading: '',
    inlineTitle: secretaryTitle || 'Thư ký Khoa Cận Lâm Sàng',
  };
};

const extractMeetingEndTimeLabel = (timeRange?: string): string => {
  const clean = String(timeRange || '').trim();
  const matches = clean.match(/(\d{1,2})\s*[:hH]\s*(\d{2})/g);
  if (matches && matches.length > 0) {
    const last = matches[matches.length - 1];
    const parts = /(\d{1,2})\s*[:hH]\s*(\d{2})/.exec(last);
    if (parts) {
      return `vào lúc ${parts[1].padStart(2, '0')} giờ ${parts[2]} phút cùng ngày`;
    }
  }
  return 'cùng ngày';
};

const sanitizeLegacyMeetingPreviewText = (fullText: string, attendeesCount: number): string => {
  if (!fullText) return '';
  let out = fullText
    .replace(/={12,}/g, '────────────────────────────────────────────────────────────')
    .replace(
      /(?:—|-)\s*Ngày\s+(\d{4})-(\d{2})-(\d{2})/g,
      (_m, y, m, d) => `— Ngày ${d}/${m}/${y}`
    );

  const countText =
    attendeesCount > 0
      ? `Tổng số ${attendeesCount} nhân sự Khoa Cận Lâm Sàng (vắng: 0; có danh sách điểm danh lưu hồ sơ).`
      : 'Cán bộ, nhân viên Khoa Cận Lâm Sàng theo lịch phân công.';

  out = out.replace(
    /•\s*Thành phần tham dự(?:\s*\(\d+\s*nhân sự\))?:\s*[^\n]*(?:\n(?![•\n]|I\.)[^\n]*)*/u,
    `• Thành phần tham dự: ${countText}`
  );

  return out;
};

export const MeetingManagementView: React.FC<MeetingManagementViewProps> = ({ onShowToast }) => {
  const [meetings, setMeetings] = useState<MeetingItem[]>([]);
  const [selectedMeeting, setSelectedMeeting] = useState<MeetingItem | null>(null);
  const [staffProfiles, setStaffProfiles] = useState<StaffProfile[]>([]);
  
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [editingMeetingId, setEditingMeetingId] = useState<string | null>(null);
  const [showMinutesModal, setShowMinutesModal] = useState(false);
  const [isEditingMinutes, setIsEditingMinutes] = useState(false);
  const [confirmDeleteMeeting, setConfirmDeleteMeeting] = useState<MeetingItem | null>(null);

  // AI Detailed Meeting Minutes modal state
  const [showAiReportModal, setShowAiReportModal] = useState(false);
  const [aiReportLoading, setAiReportLoading] = useState(false);
  const [aiReportError, setAiReportError] = useState<string | null>(null);
  const [aiReportPreviewStats, setAiReportPreviewStats] = useState<MeetingTechniqueStatsBundle | null>(null);
  const [aiReportDraft, setAiReportDraft] = useState<AIDetailedMeetingMinutesReport | null>(null);
  const [aiModalTab, setAiModalTab] = useState<'document' | 'stats'>('document');
  const [copiedAiDoc, setCopiedAiDoc] = useState(false);

  // Create / Edit meeting form state
  const [formTitle, setFormTitle] = useState('');
  const [formCategory, setFormCategory] = useState<MeetingItem['category']>('Giao ban khoa');
  const [formDate, setFormDate] = useState(() => getTodayISODateVN());
  const [formTime, setFormTime] = useState('07:30 - 08:30');
  const [formLocation, setFormLocation] = useState('Phòng Giao ban Khoa Cận Lâm Sàng');
  const [formChairperson, setFormChairperson] = useState('');
  const [formSecretary, setFormSecretary] = useState('');
  const [formAttendees, setFormAttendees] = useState<string[]>([]);
  const [formStatus, setFormStatus] = useState<MeetingItem['status']>('Sắp diễn ra');
  const [formAgenda, setFormAgenda] = useState('');

  // Form states for meeting minutes
  const [minutesSummary, setMinutesSummary] = useState('');
  const [discussionInput, setDiscussionInput] = useState('');
  const [conclusionsInput, setConclusionsInput] = useState('');
  const [actionTitle, setActionTitle] = useState('');
  const [actionAssignee, setActionAssignee] = useState('');
  const [actionDueDate, setActionDueDate] = useState('');
  const [actionList, setActionList] = useState<MeetingActionItem[]>([]);

  useEffect(() => {
    const loadData = () => {
      const list = storageService.getMeetingItems();
      const activeStaff = filterActiveStaffProfiles(storageService.getStaffProfiles());
      setMeetings(list);
      setStaffProfiles(activeStaff);
      setActionAssignee((prev) =>
        prev && activeStaff.some((s) => s.fullName === prev)
          ? prev
          : activeStaff[0]?.fullName || ''
      );
      setSelectedMeeting((prev) => {
        if (!prev) return list[0] || null;
        return list.find((m) => m.id === prev.id) || list[0] || null;
      });
    };
    loadData();
    return storageService.subscribe(loadData);
  }, []);

  const roomLocations = useMemo(() => {
    const base = ['Phòng Giao ban Khoa Cận Lâm Sàng', 'Hội trường Bệnh viện', 'Họp trực tuyến Google Meet'];
    const roomNames = storageService.getRooms().map((r) => r.name);
    return Array.from(new Set([...base, ...roomNames]));
  }, [meetings.length]);

  const openCreateMeetingModal = () => {
    const currentUser = storageService.getCurrentUser();
    const { chairperson, secretary } = resolveDefaultMeetingLeadership(
      staffProfiles,
      storageService.getUsers(),
      currentUser.name
    );
    setEditingMeetingId(null);
    setFormTitle('');
    setFormCategory('Giao ban khoa');
    setFormDate(getTodayISODateVN());
    setFormTime('07:30 - 08:30');
    setFormLocation('Phòng Giao ban Khoa Cận Lâm Sàng');
    setFormChairperson(chairperson);
    setFormSecretary(secretary);
    setFormAttendees(staffProfiles.slice(0, 4).map((s) => s.fullName));
    setFormStatus('Sắp diễn ra');
    setFormAgenda('');
    setShowCreateModal(true);
  };

  const openEditMeetingModal = (meeting: MeetingItem) => {
    setEditingMeetingId(meeting.id);
    setFormTitle(meeting.title);
    setFormCategory(meeting.category);
    setFormDate(meeting.date);
    setFormTime(meeting.time);
    setFormLocation(meeting.location);
    setFormChairperson(meeting.chairperson);
    setFormSecretary(meeting.secretary);
    setFormAttendees(meeting.attendees || []);
    setFormStatus(meeting.status);
    setFormAgenda(meeting.agenda);
    setShowCreateModal(true);
  };

  const handleSaveMeetingSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!formTitle.trim()) {
      onShowToast?.('Thiếu tiêu đề', 'Vui lòng nhập tiêu đề cuộc họp.', 'warning');
      return;
    }
    const existing = editingMeetingId ? meetings.find((m) => m.id === editingMeetingId) : null;
    const savedItem: MeetingItem = {
      id: existing ? existing.id : `MTG-${Date.now().toString().slice(-6)}`,
      title: formTitle.trim(),
      category: formCategory,
      date: formDate || getTodayISODateVN(),
      time: formTime.trim() || '07:30 - 08:30',
      location: formLocation.trim() || 'Phòng Giao ban Khoa Cận Lâm Sàng',
      chairperson: formChairperson.trim() || storageService.getCurrentUser().name,
      secretary: formSecretary.trim() || storageService.getCurrentUser().name,
      attendees: formAttendees,
      status: formStatus,
      agenda: formAgenda.trim() || 'Trao đổi chuyên môn và kế hoạch công tác khoa.',
      minutes: existing?.minutes,
      attachments: existing?.attachments,
    };

    const saved = storageService.saveMeetingItem(savedItem);
    setSelectedMeeting(saved);
    setShowCreateModal(false);
    onShowToast?.(
      existing ? 'Đã cập nhật lịch họp' : 'Đã lên lịch cuộc họp mới',
      `${saved.title} (${saved.date} · ${saved.time})`,
      'success'
    );
  };

  const allStaffAttendeeNames = useMemo(
    () => Array.from(new Set(staffProfiles.map((s) => s.fullName).filter(Boolean))),
    [staffProfiles]
  );

  const chairpersonComboboxOptions: ComboboxOption[] = useMemo(() => {
    const base: ComboboxOption[] = staffProfiles.map((s) => ({
      value: s.fullName,
      label: s.fullName,
      badge: s.title || undefined,
      subLabel: s.departmentSection || undefined,
    }));
    if (formChairperson && !base.some((o) => o.value === formChairperson)) {
      base.push({ value: formChairperson, label: formChairperson });
    }
    return base;
  }, [staffProfiles, formChairperson]);

  const secretaryComboboxOptions: ComboboxOption[] = useMemo(() => {
    const base: ComboboxOption[] = staffProfiles.map((s) => ({
      value: s.fullName,
      label: s.fullName,
      badge: s.title || undefined,
      subLabel: s.departmentSection || undefined,
    }));
    if (formSecretary && !base.some((o) => o.value === formSecretary)) {
      base.push({ value: formSecretary, label: formSecretary });
    }
    return base;
  }, [staffProfiles, formSecretary]);

  const assigneeComboboxOptions: ComboboxOption[] = useMemo(
    () =>
      staffProfiles.map((s) => ({
        value: s.fullName,
        label: s.fullName,
        closedLabel: s.fullName,
        badge: s.title || undefined,
        subLabel: s.departmentSection || undefined,
      })),
    [staffProfiles]
  );

  const isAllAttendeesSelected =
    allStaffAttendeeNames.length > 0 &&
    allStaffAttendeeNames.every((name) => formAttendees.includes(name));

  const isPartialAttendeesSelected =
    !isAllAttendeesSelected &&
    allStaffAttendeeNames.some((name) => formAttendees.includes(name));

  const handleToggleAttendee = (fullName: string) => {
    setFormAttendees((prev) =>
      prev.includes(fullName) ? prev.filter((n) => n !== fullName) : [...prev, fullName]
    );
  };

  const handleToggleAllAttendees = () => {
    if (isAllAttendeesSelected) {
      setFormAttendees([]);
    } else {
      setFormAttendees(allStaffAttendeeNames);
    }
  };

  const openCreateMinutesModal = () => {
    setIsEditingMinutes(false);
    setMinutesSummary('');
    setDiscussionInput('');
    setConclusionsInput('');
    setActionTitle('');
    setActionList([]);
    setActionAssignee(staffProfiles[0]?.fullName || '');
    setShowMinutesModal(true);
  };

  const openEditMinutesModal = (meeting: MeetingItem) => {
    if (!meeting.minutes) {
      openCreateMinutesModal();
      return;
    }
    setIsEditingMinutes(true);
    setMinutesSummary(meeting.minutes.summary || '');
    setDiscussionInput((meeting.minutes.keyDiscussions || []).join('\n'));
    setConclusionsInput((meeting.minutes.conclusions || []).join('\n'));
    setActionTitle('');
    setActionList((meeting.minutes.actionItems || []).map((a) => ({ ...a })));
    setActionAssignee(staffProfiles[0]?.fullName || '');
    setShowMinutesModal(true);
  };

  const handleAddActionItem = () => {
    const assignee = actionAssignee || staffProfiles[0]?.fullName || '';
    if (!actionTitle.trim() || !assignee) return;
    const item: MeetingActionItem = {
      id: `ACT-${Date.now()}`,
      taskTitle: actionTitle.trim(),
      assigneeName: assignee,
      dueDate: actionDueDate || new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
      priority: 'Cao',
      status: 'Chưa giao'
    };
    setActionList([...actionList, item]);
    setActionTitle('');
  };

  const handleRemoveActionItem = (index: number) => {
    setActionList((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleSaveMinutes = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedMeeting) return;

    const existingMinutes = isEditingMinutes ? selectedMeeting.minutes : undefined;
    const parsedDiscussions = discussionInput
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const parsedConclusions = conclusionsInput
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    const minutes: MeetingMinutes = {
      id: existingMinutes?.id || `MIN-${Date.now()}`,
      summary:
        minutesSummary ||
        existingMinutes?.summary ||
        'Biên bản ghi nhận đầy đủ các nội dung thảo luận và kết luận chỉ đạo của Chủ trì.',
      keyDiscussions:
        parsedDiscussions.length > 0
          ? parsedDiscussions
          : ['Thảo luận chuyên môn và kế hoạch bảo trì.'],
      conclusions:
        parsedConclusions.length > 0
          ? parsedConclusions
          : ['Chủ trì thống nhất phê duyệt các nội dung báo cáo.'],
      actionItems: actionList,
      recordedBy: existingMinutes?.recordedBy || storageService.getCurrentUser().name,
      approvedBy: selectedMeeting.chairperson || existingMinutes?.approvedBy || '',
      aiDetailedReport: existingMinutes?.aiDetailedReport,
    };

    const updated = storageService.saveMeetingMinutes(selectedMeeting.id, minutes);
    if (updated) setSelectedMeeting(updated);
    setShowMinutesModal(false);
    setIsEditingMinutes(false);
    onShowToast?.(
      'Biên bản cuộc họp',
      existingMinutes ? 'Đã cập nhật biên bản cuộc họp thành công!' : 'Đã lưu biên bản cuộc họp thành công!',
      'success'
    );
  };

  const handleConfirmDeleteMeeting = () => {
    if (!confirmDeleteMeeting) return;
    const deletedTitle = confirmDeleteMeeting.title;
    const deletedId = confirmDeleteMeeting.id;
    const ok = storageService.deleteMeetingItem(deletedId);
    setConfirmDeleteMeeting(null);
    if (ok) {
      if (selectedMeeting?.id === deletedId) {
        const remaining = storageService.getMeetingItems();
        setSelectedMeeting(remaining[0] || null);
      }
      onShowToast?.('Đã xóa cuộc họp', `Đã xóa "${deletedTitle}" khỏi danh sách cuộc họp.`, 'info');
    }
  };

  const computeClientTechniqueStats = async (meeting: MeetingItem): Promise<MeetingTechniqueStatsBundle> => {
    const plan = detectMeetingReportPlan(meeting.title, meeting.date, getTodayISODateVN());
    const distinctYears = Array.from(new Set(plan.monthsToLoad.map((m) => m.year)));
    const itemsByYearMonth: Record<string, ArchivedCaseReportItem[]> = {};

    for (const yr of distinctYears) {
      const store = await reportArchiveService.hydrateYearArchiveFromIDB(yr);
      for (const target of plan.monthsToLoad) {
        if (target.year !== yr) continue;
        const monthKey = `Tháng ${target.monthNumber}`;
        itemsByYearMonth[makeYearMonthKey(yr, target.monthNumber)] = store[monthKey] || [];
      }
    }

    return aggregateTechniqueStatsForPlan(itemsByYearMonth, plan);
  };

  const runGenerateAiDetailedMinutes = async (meeting: MeetingItem) => {
    setAiReportLoading(true);
    setAiReportError(null);
    setCopiedAiDoc(false);

    try {
      const statsBundle = await computeClientTechniqueStats(meeting);
      setAiReportPreviewStats(statsBundle);
      const report = await aiService.generateDetailedMeetingMinutes({
        meeting,
        clientStats: statsBundle,
      });
      setAiReportDraft(report);
      setAiModalTab('document');
    } catch (err: any) {
      setAiReportError(
        err?.message || 'Không thể tạo biên bản chi tiết bằng AI. Vui lòng thử lại.'
      );
    } finally {
      setAiReportLoading(false);
    }
  };

  const handleOpenAiDetailedMinutes = async (meeting: MeetingItem, forceRegenerate = false) => {
    setShowAiReportModal(true);
    setAiReportError(null);
    setCopiedAiDoc(false);
    setAiModalTab('document');

    const savedAi = meeting.minutes?.aiDetailedReport;
    if (savedAi && !forceRegenerate) {
      setAiReportDraft(savedAi);
      const statsBundle = await computeClientTechniqueStats(meeting).catch(() => null);
      if (statsBundle) {
        setAiReportPreviewStats(statsBundle);
      }
      return;
    }

    setAiReportDraft(savedAi || null);
    await runGenerateAiDetailedMinutes(meeting);
  };

  const handleSaveAiDetailedReportToMeeting = () => {
    if (!selectedMeeting || !aiReportDraft) return;
    const baseMinutes: MeetingMinutes = selectedMeeting.minutes
      ? { ...selectedMeeting.minutes }
      : {
          id: `MIN-${Date.now()}`,
          summary: aiReportDraft.executiveOverview || 'Biên bản chi tiết cuộc họp tổng hợp bởi AI.',
          keyDiscussions:
            aiReportDraft.discussionSynthesis.length > 0
              ? aiReportDraft.discussionSynthesis
              : ['Thảo luận chuyên môn và đánh giá số liệu kỹ thuật thực hiện.'],
          conclusions:
            aiReportDraft.leadershipConclusions.length > 0
              ? aiReportDraft.leadershipConclusions
              : ['Chủ trì thống nhất các nội dung triển khai trong kỳ tới.'],
          actionItems: [],
          recordedBy: selectedMeeting.secretary || storageService.getCurrentUser().name,
          approvedBy: selectedMeeting.chairperson || '',
        };

    const updatedMinutes: MeetingMinutes = {
      ...baseMinutes,
      summary: baseMinutes.summary || aiReportDraft.executiveOverview,
      aiDetailedReport: aiReportDraft,
    };

    const updated = storageService.saveMeetingMinutes(selectedMeeting.id, updatedMinutes);
    if (updated) setSelectedMeeting(updated);
    onShowToast?.(
      'Đã lưu biên bản chi tiết AI',
      `Đã lưu biên bản chi tiết cho cuộc họp "${selectedMeeting.title}".`,
      'success'
    );
  };

  const handleCopyAiDocument = async (textToCopy?: string) => {
    const rawText = textToCopy || aiReportDraft?.fullDocumentText || '';
    if (!rawText) return;
    const text = sanitizeLegacyMeetingPreviewText(
      rawText,
      selectedMeeting?.attendees?.length || 0
    );
    try {
      await navigator.clipboard.writeText(text);
      setCopiedAiDoc(true);
      setTimeout(() => setCopiedAiDoc(false), 2000);
      onShowToast?.('Đã sao chép', 'Đã sao chép toàn văn biên bản chi tiết vào bộ nhớ tạm.', 'success');
    } catch {
      onShowToast?.('Không thể sao chép', 'Trình duyệt không cho phép truy cập clipboard tự động.', 'warning');
    }
  };

  const handleDownloadAiWordDoc = (meeting: MeetingItem, report: AIDetailedMeetingMinutesReport) => {
    const escapeHtml = (str: string) =>
      String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const dateParts = parseMeetingDateParts(meeting.date || report.endDateIso);
    const allUsers = storageService.getUsers();
    const chairpersonName = (meeting.chairperson || 'Lãnh đạo Khoa').trim();
    const secretaryName = (
      meeting.secretary ||
      meeting.minutes?.recordedBy ||
      'Thư ký Khoa'
    ).trim();

    const chairInfo = resolveMeetingSignerInfo(chairpersonName, staffProfiles, allUsers, 'chair');
    const secretaryInfo = resolveMeetingSignerInfo(secretaryName, staffProfiles, allUsers, 'secretary');

    const attendeesCount = (meeting.attendees || []).length;
    const attendeesSummary =
      attendeesCount > 0
        ? `<strong>Tổng số ${attendeesCount} nhân sự Khoa Cận Lâm Sàng</strong> <i>(vắng: 0; có danh sách điểm danh lưu hồ sơ)</i>.`
        : 'Cán bộ, nhân viên Khoa Cận Lâm Sàng theo lịch phân công.';

    const snap = report.statsSnapshot || aiReportPreviewStats || undefined;
    const totalCases = snap?.totalCases || 0;
    const bhytCases = snap?.bhytCases || 0;
    const nhanDanCases = snap?.nhanDanCases || 0;
    const bhytPct = totalCases > 0 ? Math.round((bhytCases / totalCases) * 1000) / 10 : 0;
    const nhanDanPct = totalCases > 0 ? Math.round((nhanDanCases / totalCases) * 1000) / 10 : 0;

    const overviewParagraphsHtml = (report.executiveOverview || '')
      .split(/\n+/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => `<p class="body-para">${escapeHtml(p)}</p>`)
      .join('');

    const statsParagraphsHtml = (report.professionalStatsAnalysis || '')
      .split(/\n+/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => `<p class="body-para">${escapeHtml(p)}</p>`)
      .join('');

    const comparisonDisplay =
      typeof snap?.comparisonTotalCases === 'number'
        ? `${snap.comparisonTotalCases.toLocaleString('vi-VN')} lượt${
            typeof snap.diffPercentage === 'number'
              ? ` (${snap.diffPercentage >= 0 ? '+' : ''}${snap.diffPercentage}%)`
              : ''
          }`
        : `${snap?.byCategory?.length || 0} bộ phận`;
    const comparisonHeading =
      typeof snap?.comparisonTotalCases === 'number' && snap?.comparisonLabel
        ? `So với ${snap.comparisonLabel}`
        : 'Số bộ phận hoạt động';

    const byCategoryRowsHtml = (snap?.byCategory || [])
      .map(
        (cat, idx) => `
          <tr>
            <td style="text-align:center;">${idx + 1}</td>
            <td style="font-weight:bold;">${escapeHtml(cat.category)}</td>
            <td style="text-align:center;">${(cat.techniqueCount ?? 0).toLocaleString('vi-VN')}</td>
            <td style="text-align:right;">${cat.bh.toLocaleString('vi-VN')}</td>
            <td style="text-align:right;">${cat.nd.toLocaleString('vi-VN')}</td>
            <td style="text-align:right;font-weight:bold;">${cat.total.toLocaleString('vi-VN')}</td>
            <td style="text-align:right;">${cat.sharePct}%</td>
          </tr>`
      )
      .join('');

    const rawDiscussions =
      report.discussionSynthesis && report.discussionSynthesis.length > 0
        ? report.discussionSynthesis
        : meeting.minutes?.keyDiscussions || [];
    const discussionItemsHtml =
      rawDiscussions.length > 0
        ? rawDiscussions
            .map((item, idx) => {
              const { topic, body } = splitDiscussionTopic(item);
              if (!body && !topic) return '';
              return `<p class="body-para"><strong>${idx + 1}.</strong> ${
                topic ? `<strong>${escapeHtml(topic)}</strong> ` : ''
              }${escapeHtml(body)}</p>`;
            })
            .filter(Boolean)
            .join('')
        : '<p class="body-para">Không có nội dung thảo luận phát sinh thêm ngoài chương trình.</p>';

    const rawConclusions =
      report.leadershipConclusions && report.leadershipConclusions.length > 0
        ? report.leadershipConclusions
        : meeting.minutes?.conclusions || [];
    const conclusionItemsHtml =
      rawConclusions.length > 0
        ? rawConclusions
            .map((item, idx) => {
              const cleaned = cleanMinuteItemPrefix(item);
              return cleaned
                ? `<p class="body-para"><strong>${idx + 1}.</strong> ${escapeHtml(cleaned)}</p>`
                : '';
            })
            .filter(Boolean)
            .join('')
        : '<p class="body-para">Chủ trì thống nhất tiếp tục duy trì chất lượng chuyên môn, tuân thủ quy trình kỹ thuật theo kế hoạch khoa.</p>';

    const actionItems = meeting.minutes?.actionItems || [];
    const actionItemsHtml =
      actionItems.length > 0
        ? `<table class="data-table">
            <thead>
              <tr>
                <th style="width:34pt;">STT</th>
                <th>Nội dung nhiệm vụ</th>
                <th style="width:115pt;">Người phụ trách</th>
                <th style="width:72pt;">Hạn hoàn thành</th>
                <th style="width:82pt;">Trạng thái</th>
              </tr>
            </thead>
            <tbody>
              ${actionItems
                .map(
                  (a, idx) => `
                  <tr>
                    <td style="text-align:center;">${idx + 1}</td>
                    <td>${escapeHtml(a.taskTitle || '')}</td>
                    <td>${escapeHtml(a.assigneeName || 'Chưa phân công')}</td>
                    <td style="text-align:center;">${escapeHtml(
                      a.dueDate ? formatDateVN(a.dueDate, a.dueDate) : 'Theo tiến độ'
                    )}</td>
                    <td style="text-align:center;">${escapeHtml(a.status || 'Chưa giao')}</td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table>`
        : '<p class="body-para">Cuộc họp không phát sinh nhiệm vụ giao việc riêng ngoài phân công chuyên môn thường quy.</p>';

    // Group appendix techniques by category with group subtotal rows
    const techniques = snap?.techniques || [];
    let appendixHtml = '';
    if (techniques.length > 0) {
      const groupedTech = new Map<string, typeof techniques>();
      for (const tech of techniques) {
        const list = groupedTech.get(tech.category) || [];
        list.push(tech);
        groupedTech.set(tech.category, list);
      }
      const appendixRows: string[] = [];
      groupedTech.forEach((techList, catName) => {
        const catBh = techList.reduce((acc, t) => acc + t.bh, 0);
        const catNd = techList.reduce((acc, t) => acc + t.nd, 0);
        const catTotal = techList.reduce((acc, t) => acc + t.total, 0);
        appendixRows.push(`
          <tr class="cat-subtotal-row">
            <td colspan="2">${escapeHtml(catName)} (${techList.length} kỹ thuật)</td>
            <td style="text-align:right;">${catBh.toLocaleString('vi-VN')}</td>
            <td style="text-align:right;">${catNd.toLocaleString('vi-VN')}</td>
            <td style="text-align:right;">${catTotal.toLocaleString('vi-VN')}</td>
          </tr>
        `);
        techList.forEach((t, idx) => {
          appendixRows.push(`
            <tr>
              <td style="text-align:center;">${idx + 1}</td>
              <td>${escapeHtml(t.name)}</td>
              <td style="text-align:right;">${t.bh.toLocaleString('vi-VN')}</td>
              <td style="text-align:right;">${t.nd.toLocaleString('vi-VN')}</td>
              <td style="text-align:right;font-weight:bold;">${t.total.toLocaleString('vi-VN')}</td>
            </tr>
          `);
        });
      });

      appendixHtml = `
        <br clear="all" style="page-break-before:always;" />
        <div class="appendix-header">PHỤ LỤC: CHI TIẾT CÁC KỸ THUẬT THỰC HIỆN</div>
        <div class="appendix-sub">Kỳ thống kê: ${escapeHtml(report.periodLabel)} — Tổng số ${techniques.length} kỹ thuật phát sinh</div>
        <table class="data-table">
          <thead>
            <tr>
              <th style="width:36pt;">STT</th>
              <th>Tên kỹ thuật / Bộ phận</th>
              <th style="width:74pt;text-align:right;">BHYT</th>
              <th style="width:74pt;text-align:right;">Nhân dân</th>
              <th style="width:78pt;text-align:right;">Tổng cộng</th>
            </tr>
          </thead>
          <tbody>
            ${appendixRows.join('')}
            <tr class="grand-total-row">
              <td colspan="2" style="text-align:center;text-transform:uppercase;">TỔNG CỘNG TOÀN KHOA</td>
              <td style="text-align:right;">${bhytCases.toLocaleString('vi-VN')}</td>
              <td style="text-align:right;">${nhanDanCases.toLocaleString('vi-VN')}</td>
              <td style="text-align:right;">${totalCases.toLocaleString('vi-VN')}</td>
            </tr>
          </tbody>
        </table>
      `;
    }

    const meetingEndLabel = extractMeetingEndTimeLabel(meeting.time);
    const docTitleText = (
      report.documentTitle ||
      `BIÊN BẢN ${meeting.title}`
    ).toUpperCase();

    const htmlContent = `<!DOCTYPE html>
<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(docTitleText)}</title>
  <style>
    @page {
      size: A4 portrait;
      margin: 20mm 15mm 20mm 25mm;
    }
    body {
      font-family: 'Times New Roman', Times, serif;
      font-size: 13pt;
      line-height: 1.4;
      color: #0f172a;
      margin: 0;
    }
    .header-table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 14pt;
    }
    .header-table td {
      vertical-align: top;
      text-align: center;
      font-size: 12pt;
      line-height: 1.3;
      padding: 0;
    }
    .org-parent {
      font-size: 11.5pt;
      font-weight: normal;
      text-transform: uppercase;
    }
    .org-dept {
      font-size: 12pt;
      font-weight: bold;
      text-transform: uppercase;
    }
    .quoc-hieu {
      font-size: 12pt;
      font-weight: bold;
      text-transform: uppercase;
    }
    .tieu-ngu {
      font-size: 12.5pt;
      font-weight: bold;
    }
    .header-rule {
      width: 110pt;
      border-bottom: 1pt solid #0f172a;
      margin: 3pt auto 5pt auto;
    }
    .doc-number {
      font-size: 11.5pt;
      margin-top: 2pt;
    }
    .doc-place-date {
      font-size: 12pt;
      font-style: italic;
      margin-top: 2pt;
    }
    .doc-title {
      text-align: center;
      font-size: 14.5pt;
      font-weight: bold;
      text-transform: uppercase;
      margin: 12pt 0 4pt 0;
      line-height: 1.3;
    }
    .doc-subtitle {
      text-align: center;
      font-size: 12.5pt;
      font-weight: bold;
      margin: 0 0 12pt 0;
      color: #1e293b;
    }
    .section-heading {
      font-size: 13pt;
      font-weight: bold;
      text-transform: uppercase;
      margin: 12pt 0 5pt 0;
      color: #0f172a;
      page-break-after: avoid;
    }
    .sub-heading {
      font-size: 12.5pt;
      font-weight: bold;
      margin: 7pt 0 3pt 0;
      page-break-after: avoid;
    }
    .body-para {
      margin: 4pt 0;
      text-align: justify;
      text-indent: 18pt;
      font-size: 12.5pt;
      line-height: 1.42;
    }
    .meta-table {
      width: 100%;
      border-collapse: collapse;
      margin: 4pt 0 8pt 0;
      font-size: 12.5pt;
    }
    .meta-table td {
      padding: 2.5pt 4pt;
      vertical-align: top;
      line-height: 1.35;
    }
    .meta-label {
      width: 145pt;
      font-weight: bold;
    }
    .kpi-table {
      width: 100%;
      border-collapse: collapse;
      margin: 8pt 0 10pt 0;
      page-break-inside: avoid;
    }
    .kpi-table td {
      border: 1pt solid #94a3b8;
      background-color: #f8fafc;
      padding: 6pt 6pt;
      text-align: center;
      width: 25%;
      vertical-align: middle;
    }
    .kpi-label {
      font-size: 10pt;
      text-transform: uppercase;
      color: #475569;
      font-weight: bold;
    }
    .kpi-val {
      font-size: 13pt;
      font-weight: bold;
      color: #0f172a;
      margin-top: 2pt;
    }
    .kpi-sub {
      font-size: 10pt;
      color: #334155;
      margin-top: 1pt;
    }
    .data-table {
      width: 100%;
      border-collapse: collapse;
      margin: 6pt 0 10pt 0;
      font-size: 11.5pt;
    }
    .data-table th {
      background-color: #e2e8f0;
      color: #0f172a;
      font-weight: bold;
      border: 1pt solid #64748b;
      padding: 5pt 6pt;
      text-align: center;
    }
    .data-table td {
      border: 1pt solid #94a3b8;
      padding: 4.5pt 6pt;
      vertical-align: middle;
    }
    .cat-subtotal-row td {
      background-color: #f1f5f9;
      font-weight: bold;
      color: #0f172a;
    }
    .grand-total-row td {
      background-color: #e2e8f0;
      font-weight: bold;
      color: #0f172a;
      border-top: 1.5pt solid #334155;
    }
    .closing-block {
      margin-top: 14pt;
      page-break-inside: avoid;
    }
    .signature-table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 14pt;
      page-break-inside: avoid;
    }
    .signature-table td {
      width: 50%;
      text-align: center;
      vertical-align: top;
      font-size: 12pt;
      line-height: 1.35;
      padding: 0 6pt;
    }
    .sig-role {
      font-weight: bold;
      text-transform: uppercase;
      font-size: 12pt;
    }
    .sig-note {
      font-style: italic;
      font-size: 11pt;
    }
    .sig-space {
      height: 52pt;
      line-height: 52pt;
    }
    .sig-name {
      font-weight: bold;
      font-size: 12.5pt;
    }
    .appendix-header {
      text-align: center;
      font-size: 13.5pt;
      font-weight: bold;
      text-transform: uppercase;
      margin: 4pt 0 3pt 0;
    }
    .appendix-sub {
      text-align: center;
      font-size: 11.5pt;
      font-style: italic;
      color: #334155;
      margin-bottom: 10pt;
    }
  </style>
</head>
<body>
  <table class="header-table">
    <tr>
      <td style="width:45%;">
        <div class="org-parent">BỆNH VIỆN ĐA KHOA SÔNG THƯƠNG</div>
        <div class="org-dept">KHOA CẬN LÂM SÀNG</div>
        <div class="header-rule" style="width:90pt;"></div>
        <div class="doc-number">Số: ......../BB-KCLS</div>
      </td>
      <td style="width:55%;">
        <div class="quoc-hieu">CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM</div>
        <div class="tieu-ngu">Độc lập - Tự do - Hạnh phúc</div>
        <div class="header-rule" style="width:130pt;"></div>
        <div class="doc-place-date">Bắc Giang, ngày ${dateParts.dd} tháng ${dateParts.mm} năm ${dateParts.yyyy}</div>
      </td>
    </tr>
  </table>

  <div class="doc-title">${escapeHtml(docTitleText)}</div>
  <div class="doc-subtitle">${escapeHtml(meeting.title)} — Ngày ${dateParts.formatted}</div>

  <div class="section-heading">I. THÔNG TIN CHUNG VÀ THÀNH PHẦN THAM DỰ</div>
  <table class="meta-table">
    <tr>
      <td class="meta-label">1. Tên cuộc họp:</td>
      <td>${escapeHtml(meeting.title)}${meeting.category ? ` <i>(${escapeHtml(meeting.category)})</i>` : ''}</td>
    </tr>
    <tr>
      <td class="meta-label">2. Thời gian:</td>
      <td>${escapeHtml(meeting.time || 'Theo lịch khoa')} — Ngày ${dateParts.formatted}</td>
    </tr>
    <tr>
      <td class="meta-label">3. Địa điểm:</td>
      <td>${escapeHtml(meeting.location || 'Phòng Giao ban Khoa Cận Lâm Sàng')}</td>
    </tr>
    <tr>
      <td class="meta-label">4. Chủ trì cuộc họp:</td>
      <td><strong>${escapeHtml(chairpersonName)}</strong>${chairInfo.inlineTitle ? ` — ${escapeHtml(chairInfo.inlineTitle)}` : ''}</td>
    </tr>
    <tr>
      <td class="meta-label">5. Thư ký ghi biên bản:</td>
      <td><strong>${escapeHtml(secretaryName)}</strong>${secretaryInfo.inlineTitle ? ` — ${escapeHtml(secretaryInfo.inlineTitle)}` : ''}</td>
    </tr>
    <tr>
      <td class="meta-label">6. Thành phần tham dự:</td>
      <td>${attendeesSummary}</td>
    </tr>
  </table>

  <div class="section-heading">II. TỔNG QUAN VÀ TÌNH HÌNH THỰC HIỆN CHUYÊN MÔN</div>
  <div class="sub-heading">1. Kỳ đối soát số liệu kỹ thuật: ${escapeHtml(report.periodLabel)}</div>
  <p class="body-para"><i>Căn cứ xác định kỳ:</i> ${escapeHtml(report.periodReason)}</p>

  ${
    overviewParagraphsHtml
      ? `<div class="sub-heading">2. Tóm tắt tổng quan</div>${overviewParagraphsHtml}`
      : ''
  }

  <div class="sub-heading">${overviewParagraphsHtml ? '3.' : '2.'} Phân tích số liệu chuyên môn</div>
  ${statsParagraphsHtml}
  <table class="kpi-table">
    <tr>
      <td>
        <div class="kpi-label">Tổng số lượt</div>
        <div class="kpi-val">${totalCases.toLocaleString('vi-VN')}</div>
        <div class="kpi-sub">100% sản lượng</div>
      </td>
      <td>
        <div class="kpi-label">Bảo hiểm y tế</div>
        <div class="kpi-val">${bhytCases.toLocaleString('vi-VN')}</div>
        <div class="kpi-sub">Tỷ trọng: ${bhytPct}%</div>
      </td>
      <td>
        <div class="kpi-label">Nhân dân / Viện phí</div>
        <div class="kpi-val">${nhanDanCases.toLocaleString('vi-VN')}</div>
        <div class="kpi-sub">Tỷ trọng: ${nhanDanPct}%</div>
      </td>
      <td>
        <div class="kpi-label">${escapeHtml(comparisonHeading)}</div>
        <div class="kpi-val">${escapeHtml(comparisonDisplay)}</div>
        <div class="kpi-sub">${(snap?.activeDaysCount || 0) > 0 ? `${snap?.activeDaysCount} ngày phát sinh` : 'Theo kỳ báo cáo'}</div>
      </td>
    </tr>
  </table>

  ${
    byCategoryRowsHtml
      ? `<div class="sub-heading">${overviewParagraphsHtml ? '4.' : '3.'} Tổng hợp sản lượng theo bộ phận chuyên môn</div>
         <table class="data-table">
           <thead>
             <tr>
               <th style="width:34pt;">STT</th>
               <th style="text-align:left;">Bộ phận / Nhóm kỹ thuật</th>
               <th style="width:48pt;">Số KT</th>
               <th style="width:72pt;text-align:right;">BHYT</th>
               <th style="width:72pt;text-align:right;">Nhân dân</th>
               <th style="width:72pt;text-align:right;">Tổng lượt</th>
               <th style="width:58pt;text-align:right;">Tỷ trọng</th>
             </tr>
           </thead>
           <tbody>
             ${byCategoryRowsHtml}
             <tr class="grand-total-row">
               <td colspan="3" style="text-align:center;text-transform:uppercase;">Tổng cộng</td>
               <td style="text-align:right;">${bhytCases.toLocaleString('vi-VN')}</td>
               <td style="text-align:right;">${nhanDanCases.toLocaleString('vi-VN')}</td>
               <td style="text-align:right;">${totalCases.toLocaleString('vi-VN')}</td>
               <td style="text-align:right;">100%</td>
             </tr>
           </tbody>
         </table>`
      : ''
  }

  <div class="section-heading">III. NỘI DUNG THẢO LUẬN CHI TIẾT</div>
  ${discussionItemsHtml}

  <div class="section-heading">IV. KẾT LUẬN CHỈ ĐẠO CỦA CHỦ TRÌ</div>
  ${conclusionItemsHtml}

  <div class="section-heading">V. PHÂN CÔNG NHIỆM VỤ TRIỂN KHAI SAU HỌP</div>
  ${actionItemsHtml}

  <div class="closing-block">
    <p class="body-para">Biên bản cuộc họp kết thúc ${escapeHtml(meetingEndLabel)}, đã được thông qua trước toàn thể thành viên tham dự, thống nhất nội dung và ký xác nhận để lưu hồ sơ và báo cáo theo quy định.</p>
    <table class="signature-table">
      <tr>
        <td>
          <div style="font-size:11.5pt;">&nbsp;</div>
          <div class="sig-role">THƯ KÝ GHI BIÊN BẢN</div>
          <div class="sig-note">(Ký và ghi rõ họ tên)</div>
          <div class="sig-space">&nbsp;</div>
          <div class="sig-name">${escapeHtml(secretaryName)}</div>
          ${secretaryInfo.inlineTitle ? `<div style="font-size:11pt;color:#334155;">${escapeHtml(secretaryInfo.inlineTitle)}</div>` : ''}
        </td>
        <td>
          <div style="font-style:italic;font-size:11.5pt;">Bắc Giang, ngày ${dateParts.dd} tháng ${dateParts.mm} năm ${dateParts.yyyy}</div>
          <div class="sig-role">CHỦ TRÌ CUỘC HỌP</div>
          ${chairInfo.roleHeading ? `<div class="sig-role">${escapeHtml(chairInfo.roleHeading)}</div>` : ''}
          <div class="sig-note">(Ký, xác nhận và ghi rõ họ tên)</div>
          <div class="sig-space">&nbsp;</div>
          <div class="sig-name">${escapeHtml(chairpersonName)}</div>
        </td>
      </tr>
    </table>
  </div>

  ${appendixHtml}
</body>
</html>`;

    const blob = new Blob(['\ufeff', htmlContent], { type: 'application/msword;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const safeName = meeting.title.replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 50);
    a.download = `BienBanChiTiet_${safeName}_${meeting.date || 'CLS'}.doc`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  // Convert Meeting Action Item directly to TaskManager task!
  const handleConvertToTask = (meeting: MeetingItem, action: MeetingActionItem) => {
    const nowStr = new Date().toLocaleString('vi-VN');
    const allUsers = storageService.getUsers();
    const allDepts = storageService.getDepartments();
    const newTask: TaskItem = {
      id: `TSK-MTG-${Date.now()}`,
      title: action.taskTitle,
      description: `[Nhiệm vụ được giao từ cuộc họp: ${meeting.title}]\n\nChủ trì kết luận giao việc cho ${action.assigneeName}.`,
      dueDate: action.dueDate,
      createdDate: nowStr,
      updatedDate: nowStr,
      creator: meeting.chairperson,
      creatorId: findStaffOrUserIdByName(meeting.chairperson, staffProfiles, allUsers),
      assignee: action.assigneeName,
      assigneeId: findStaffOrUserIdByName(action.assigneeName, staffProfiles, allUsers),
      assigneeEmail: `${action.assigneeName.toLowerCase().replace(/[^a-z]/g, '')}@benhvien.vn`,
      telegramChatId: '',
      taskType: 'Hành chính',
      priority: action.priority,
      status: 'Chờ xử lý',
      level: 'Khoa Cận Lâm Sàng',
      departmentId: findDepartmentIdByName('Khoa Cận Lâm Sàng', allDepts),
      recurrence: 'Không',
      recurrenceCount: 0,
      notes: `Tự động tạo từ biên bản cuộc họp ID ${meeting.id}`,
      attachments: [],
      tags: ['Họp giao ban', 'Nhiệm vụ chỉ đạo'],
      reporter: meeting.chairperson
    };

    storageService.saveTask(newTask);

    if (meeting.minutes) {
      const updatedActionItems = meeting.minutes.actionItems.map(act => 
        act.id === action.id ? { ...act, status: 'Đã giao thành task' as const, createdTaskId: newTask.id } : act
      );
      const updatedMeeting: MeetingItem = {
        ...meeting,
        minutes: {
          ...meeting.minutes,
          actionItems: updatedActionItems,
        },
      };
      storageService.saveMeetingItem(updatedMeeting);
      setSelectedMeeting(updatedMeeting);
    }

    onShowToast?.(
      'Giao việc từ cuộc họp',
      `Đã chuyển kết luận thành Task "${action.taskTitle}" và giao cho ${action.assigneeName}!`,
      'success'
    );
  };

  return (
    <div className="space-y-4 w-full pb-8">
      {/* Header Banner */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3.5 bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-xl border border-[#DFE7F0] dark:border-slate-800 shadow-2xs">
        <div>
          <div className="flex items-center gap-2 text-[#1976D2] dark:text-blue-400 text-xs font-bold uppercase tracking-wider mb-1">
            <Users className="w-4 h-4" /> QUẢN LÝ CUỘC HỌP & GIAO VIỆC SAU HỌP
          </div>
          <h1 className="text-lg sm:text-xl font-bold text-[#263445] dark:text-white">Lịch Họp Giao Ban, Lập Biên Bản & Giao Nhiệm Vụ</h1>
          <p className="text-xs text-[#718096] dark:text-slate-400 mt-0.5">
            Theo dõi các buổi giao ban tuần, hội chẩn ca bệnh khó, ghi biên bản cuộc họp và tự động chuyển kết luận thành Task cho nhân viên.
          </p>
        </div>
        <button
          onClick={openCreateMeetingModal}
          className="inline-flex items-center gap-2 px-4 py-2 bg-[#1976D2] hover:bg-[#155A9C] text-white rounded-lg font-semibold text-xs transition-all shrink-0 cursor-pointer"
        >
          <Plus className="w-4 h-4" /> Lên Lịch Họp Mới
        </button>
      </div>

      {/* Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left Side: Meetings List (5 cols) */}
        <div className="lg:col-span-5 space-y-2.5">
          <h3 className="font-bold text-[#263445] dark:text-slate-200 text-xs uppercase tracking-wider px-1">Danh Sách Cuộc Họp Khoa</h3>
          {meetings.map(m => (
            <div
              key={m.id}
              onClick={() => setSelectedMeeting(m)}
              className={`p-3.5 rounded-xl border transition-all cursor-pointer ${
                selectedMeeting?.id === m.id
                  ? 'bg-[#EAF4FF] dark:bg-blue-950/40 border-[#1976D2] ring-1 ring-[#1976D2]/20'
                  : 'bg-white dark:bg-slate-900 border-[#DFE7F0] dark:border-slate-800 hover:border-[#1976D2]/40 dark:hover:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-bold px-2 py-0.5 bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 text-[#155A9C] dark:text-slate-300 rounded uppercase">
                  {m.category}
                </span>
                <div className="flex items-center gap-1.5">
                  <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                    m.status === 'Đã hoàn thành' ? 'bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300' : m.status === 'Hủy' ? 'bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300' : 'bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300'
                  }`}>
                    {m.status}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setConfirmDeleteMeeting(m);
                    }}
                    title="Xóa cuộc họp"
                    aria-label={`Xóa cuộc họp ${m.title}`}
                    className="p-1 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/50 transition-colors cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              <h4 className="font-bold text-[#263445] dark:text-white text-sm mt-2">{m.title}</h4>
              <p className="text-xs text-[#718096] dark:text-slate-400 mt-1 font-medium">{m.date} ({m.time}) • {m.location}</p>
              <p className="text-xs text-[#718096] dark:text-slate-500 mt-1">Chủ trì: <strong className="text-[#263445] dark:text-slate-300">{m.chairperson}</strong></p>
            </div>
          ))}
        </div>

        {/* Right Side: Meeting Detail, Minutes & Action Task Converter (7 cols) */}
        <div className="lg:col-span-7 bg-white dark:bg-slate-900 rounded-xl border border-[#DFE7F0] dark:border-slate-800 shadow-2xs p-5 space-y-5">
          {selectedMeeting ? (
            <>
              <div className="border-b border-[#DFE7F0] dark:border-slate-800 pb-4 space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-xs font-bold text-[#1976D2] dark:text-blue-400 uppercase tracking-wider">{selectedMeeting.category}</span>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-[#718096] dark:text-slate-400">Chủ trì: <strong className="text-[#263445] dark:text-slate-200">{selectedMeeting.chairperson}</strong></span>
                    <button
                      type="button"
                      onClick={() => openEditMeetingModal(selectedMeeting)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#DFE7F0] dark:border-slate-700 text-xs font-semibold text-[#155A9C] dark:text-blue-300 hover:bg-[#EAF4FF] dark:hover:bg-slate-800 cursor-pointer"
                    >
                      <Edit3 className="w-3.5 h-3.5" /> Sửa
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteMeeting(selectedMeeting)}
                      title="Xóa cuộc họp"
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-rose-200 dark:border-rose-900/60 text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> Xóa
                    </button>
                  </div>
                </div>
                <h2 className="text-lg font-bold text-[#263445] dark:text-white">{selectedMeeting.title}</h2>
                <div className="flex flex-wrap gap-4 text-xs text-[#263445] dark:text-slate-300 bg-[#F4F7FB] dark:bg-slate-800/50 p-3 rounded-lg border border-[#DFE7F0] dark:border-slate-800">
                  <span>📅 Ngày: <strong>{selectedMeeting.date}</strong></span>
                  <span>⏰ Giờ: <strong>{selectedMeeting.time}</strong></span>
                  <span>📍 Địa điểm: <strong>{selectedMeeting.location}</strong></span>
                  {selectedMeeting.secretary && <span>✍️ Thư ký: <strong>{selectedMeeting.secretary}</strong></span>}
                </div>
                {selectedMeeting.attendees && selectedMeeting.attendees.length > 0 && (
                  <p className="text-[11px] text-[#718096] dark:text-slate-400">
                    Thành phần ({selectedMeeting.attendees.length}): {selectedMeeting.attendees.join(', ')}
                  </p>
                )}
              </div>

              {/* Agenda */}
              <div className="space-y-1.5">
                <h4 className="font-bold text-xs uppercase tracking-wider text-[#718096] dark:text-slate-500">Nội dung cuộc họp (Agenda):</h4>
                <div className="p-3 bg-[#F4F7FB] dark:bg-slate-800/40 rounded-lg text-xs text-[#263445] dark:text-slate-300 whitespace-pre-line border border-[#DFE7F0] dark:border-slate-800">
                  {selectedMeeting.agenda}
                </div>
              </div>

              {/* Meeting Minutes & Conclusions Section */}
              <div className="space-y-3 pt-2 border-t border-[#DFE7F0] dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-bold text-[#263445] dark:text-white text-sm flex items-center gap-1.5">
                    <FileText className="w-4 h-4 text-[#1976D2] dark:text-blue-400" /> Biên Bản Cuộc Họp & Giao Việc
                  </h3>
                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      onClick={() => void handleOpenAiDetailedMinutes(selectedMeeting, false)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-gradient-to-r from-[#155A9C] to-[#1976D2] hover:from-[#124A82] hover:to-[#155A9C] text-white rounded-lg text-xs font-semibold shadow-2xs transition-all cursor-pointer"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      {selectedMeeting.minutes?.aiDetailedReport
                        ? 'Xem biên bản chi tiết (AI)'
                        : 'Tạo biên bản chi tiết (AI)'}
                    </button>
                    {selectedMeeting.minutes ? (
                      <button
                        type="button"
                        onClick={() => openEditMinutesModal(selectedMeeting)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 text-xs font-semibold text-[#155A9C] dark:text-blue-300 hover:bg-[#EAF4FF] dark:hover:bg-slate-800 cursor-pointer"
                      >
                        <Edit3 className="w-3.5 h-3.5" /> Chỉnh sửa biên bản
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={openCreateMinutesModal}
                        className="px-3 py-1.5 bg-[#1976D2] hover:bg-[#155A9C] text-white rounded-lg text-xs font-semibold transition-all cursor-pointer"
                      >
                        + Lập Biên Bản Họp
                      </button>
                    )}
                  </div>
                </div>

                {selectedMeeting.minutes ? (
                  <div className="p-4 bg-[#F4F7FB] dark:bg-slate-800/50 rounded-xl border border-[#DFE7F0] dark:border-slate-800 space-y-4">
                    <div>
                      <h4 className="font-bold text-xs uppercase text-[#155A9C] dark:text-blue-400 mb-1">Thảo luận chính:</h4>
                      <ul className="list-disc list-inside text-xs text-[#263445] dark:text-slate-300 space-y-1">
                        {selectedMeeting.minutes.keyDiscussions.map((disc, idx) => (
                          <li key={idx}>{disc}</li>
                        ))}
                      </ul>
                    </div>

                    <div className="pt-3 border-t border-[#DFE7F0] dark:border-slate-700/60">
                      <h4 className="font-bold text-xs uppercase text-[#155A9C] dark:text-blue-400 mb-1">Kết luận chỉ đạo của Chủ trì:</h4>
                      <ul className="list-disc list-inside text-xs text-[#263445] dark:text-slate-200 font-medium space-y-1">
                        {selectedMeeting.minutes.conclusions.map((conc, idx) => (
                          <li key={idx}>{conc}</li>
                        ))}
                      </ul>
                    </div>

                    {/* Saved AI Detailed Report Summary Card */}
                    {selectedMeeting.minutes.aiDetailedReport && (
                      <div className="pt-3 border-t border-[#DFE7F0] dark:border-slate-700/60">
                        <div className="p-3 bg-white dark:bg-slate-900 rounded-lg border border-blue-200 dark:border-blue-900/60 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                          <div className="space-y-0.5 min-w-0">
                            <div className="flex items-center gap-1.5 text-xs font-bold text-[#155A9C] dark:text-blue-300">
                              <Sparkles className="w-3.5 h-3.5 shrink-0" />
                              <span className="truncate">Biên bản chi tiết AI đã lưu</span>
                            </div>
                            <p className="text-[11px] text-[#718096] dark:text-slate-400">
                              Kỳ số liệu: <strong>{selectedMeeting.minutes.aiDetailedReport.periodLabel}</strong>
                              {typeof selectedMeeting.minutes.aiDetailedReport.statsSnapshot?.totalCases === 'number' && (
                                <> · Tổng kỹ thuật: <strong>{selectedMeeting.minutes.aiDetailedReport.statsSnapshot.totalCases.toLocaleString('vi-VN')}</strong> lượt</>
                              )}
                            </p>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() =>
                                void handleCopyAiDocument(selectedMeeting.minutes?.aiDetailedReport?.fullDocumentText)
                              }
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#DFE7F0] dark:border-slate-700 text-[11px] font-semibold text-[#263445] dark:text-slate-200 hover:bg-[#F4F7FB] dark:hover:bg-slate-800 cursor-pointer"
                            >
                              <Copy className="w-3 h-3" /> Sao chép
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleOpenAiDetailedMinutes(selectedMeeting, false)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#EAF4FF] dark:bg-blue-950/60 text-[11px] font-semibold text-[#155A9C] dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/60 cursor-pointer"
                            >
                              Xem chi tiết
                            </button>
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Action Items -> Task Converter Box */}
                    <div className="pt-3 border-t border-[#DFE7F0] dark:border-slate-700/60 space-y-2">
                      <h4 className="font-bold text-xs uppercase text-[#263445] dark:text-slate-300 flex items-center gap-1">
                        <ListTodo className="w-3.5 h-3.5 text-[#1976D2] dark:text-blue-400" /> Nhiệm vụ giao cho nhân sự sau họp:
                      </h4>
                      <div className="space-y-2">
                        {selectedMeeting.minutes.actionItems.map(action => (
                          <div key={action.id} className="p-3 bg-white dark:bg-slate-900 rounded-lg border border-[#DFE7F0] dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                            <div>
                              <p className="font-bold text-[#263445] dark:text-white">{action.taskTitle}</p>
                              <p className="text-[#718096] dark:text-slate-400 text-[11px]">Người phụ trách: <strong className="text-[#263445] dark:text-slate-200">{action.assigneeName}</strong> • Hạn hoàn thành: {action.dueDate}</p>
                            </div>
                            {action.status === 'Đã giao thành task' ? (
                              <span className="px-2.5 py-1 bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 rounded font-semibold text-[11px] border border-emerald-200 dark:border-emerald-800/60 self-start sm:self-auto">
                                ✓ Đã chuyển thành Task
                              </span>
                            ) : (
                              <button
                                onClick={() => handleConvertToTask(selectedMeeting, action)}
                                className="px-3 py-1.5 bg-[#1976D2] hover:bg-[#155A9C] text-white rounded-lg font-semibold text-xs transition-all flex items-center gap-1 self-start sm:self-auto cursor-pointer"
                              >
                                🚀 Giao Thành Task
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="p-6 text-center bg-[#F4F7FB] dark:bg-slate-800/30 rounded-xl border border-dashed border-[#DFE7F0] dark:border-slate-700">
                    <p className="text-xs text-[#718096] dark:text-slate-400">Chưa có biên bản cuộc họp. Bấm nút bên trên để ghi nhận biên bản hoặc tạo bản tổng hợp bằng AI.</p>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="p-12 text-center text-[#718096] dark:text-slate-500">Chọn cuộc họp để xem thông tin chi tiết.</div>
          )}
        </div>
      </div>

      {/* Create / Edit Meeting Modal */}
      {showCreateModal && (
        <div
          className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 overflow-y-auto"
          onClick={() => setShowCreateModal(false)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-xl max-w-2xl w-full max-h-[92dvh] overflow-y-auto p-5 pb-safe sm:pb-5 space-y-4 shadow-xl border border-[#DFE7F0] dark:border-slate-800"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-3 border-b border-[#DFE7F0] dark:border-slate-800">
              <div className="flex items-center gap-2">
                <Calendar className="w-4 h-4 text-[#1976D2]" />
                <h3 className="text-base font-bold text-[#263445] dark:text-white">
                  {editingMeetingId ? 'Chỉnh Sửa Lịch Cuộc Họp' : 'Lên Lịch Cuộc Họp Mới'}
                </h3>
              </div>
              <button
                type="button"
                aria-label="Đóng cửa sổ"
                onClick={() => setShowCreateModal(false)}
                className="min-w-[40px] min-h-[40px] md:min-w-0 md:min-h-0 flex items-center justify-center p-1 rounded-lg text-[#718096] hover:text-[#263445] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveMeetingSubmit} className="space-y-3.5 text-xs">
              <div>
                <label className="block font-semibold text-[#263445] dark:text-slate-300 mb-1">Tiêu đề cuộc họp *</label>
                <input
                  type="text"
                  required
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                  placeholder="VD: Giao ban chuyên môn Khoa Cận Lâm Sàng tuần 50"
                  className="w-full p-2.5 bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 text-[#263445] dark:text-slate-100 rounded-lg outline-none focus:border-[#1976D2]"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-semibold text-[#263445] dark:text-slate-300 mb-1">Phân loại</label>
                  <select
                    value={formCategory}
                    onChange={(e) => setFormCategory(e.target.value as MeetingItem['category'])}
                    className="w-full p-2.5 bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 rounded-lg outline-none"
                  >
                    {MEETING_CATEGORIES.map((cat) => (
                      <option key={cat} value={cat}>{cat}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-[#263445] dark:text-slate-300 mb-1">Ngày họp *</label>
                  <input
                    type="date"
                    required
                    value={formDate}
                    onChange={(e) => setFormDate(e.target.value)}
                    className="w-full p-2.5 bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 rounded-lg outline-none"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-[#263445] dark:text-slate-300 mb-1">Khung giờ</label>
                  <input
                    type="text"
                    value={formTime}
                    onChange={(e) => setFormTime(e.target.value)}
                    placeholder="07:30 - 08:30"
                    className="w-full p-2.5 bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 rounded-lg outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-[#263445] dark:text-slate-300 mb-1">Địa điểm / Phòng họp</label>
                  <select
                    value={formLocation}
                    onChange={(e) => setFormLocation(e.target.value)}
                    className="w-full p-2.5 bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 rounded-lg outline-none"
                  >
                    {Array.from(new Set([...roomLocations, ...(formLocation ? [formLocation] : [])])).map((loc) => (
                      <option key={loc} value={loc}>{loc}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-[#263445] dark:text-slate-300 mb-1">Trạng thái</label>
                  <select
                    value={formStatus}
                    onChange={(e) => setFormStatus(e.target.value as MeetingItem['status'])}
                    className="w-full p-2.5 bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 rounded-lg outline-none"
                  >
                    {MEETING_STATUSES.map((st) => (
                      <option key={st} value={st}>{st}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-[#263445] dark:text-slate-300 mb-1">Chủ trì cuộc họp</label>
                  <SearchableCombobox
                    value={formChairperson}
                    onChange={setFormChairperson}
                    options={chairpersonComboboxOptions}
                    placeholder="Nhập tên để tìm nhanh người chủ trì..."
                    emptyOptionLabel="-- Chọn người chủ trì --"
                    noResultsLabel="Không tìm thấy nhân viên phù hợp"
                    dropdownPlacement="auto"
                    inputClassName="!text-xs !py-2.5 !bg-[#F4F7FB] dark:!bg-slate-800 !border-[#DFE7F0] dark:!border-slate-700 !rounded-lg"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-[#263445] dark:text-slate-300 mb-1">Thư ký ghi biên bản</label>
                  <SearchableCombobox
                    value={formSecretary}
                    onChange={setFormSecretary}
                    options={secretaryComboboxOptions}
                    placeholder="Nhập tên để tìm nhanh thư ký..."
                    emptyOptionLabel="-- Chọn thư ký --"
                    noResultsLabel="Không tìm thấy nhân viên phù hợp"
                    dropdownPlacement="auto"
                    inputClassName="!text-xs !py-2.5 !bg-[#F4F7FB] dark:!bg-slate-800 !border-[#DFE7F0] dark:!border-slate-700 !rounded-lg"
                  />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between gap-2 mb-1.5">
                  <label className="font-semibold text-[#263445] dark:text-slate-300">
                    Thành phần tham dự ({formAttendees.length} người được chọn)
                  </label>
                  {allStaffAttendeeNames.length > 0 && (
                    <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#1976D2] dark:text-sky-400 hover:text-[#155A9C] dark:hover:text-sky-300 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={isAllAttendeesSelected}
                        ref={(el) => {
                          if (el) el.indeterminate = isPartialAttendeesSelected;
                        }}
                        onChange={handleToggleAllAttendees}
                        className="rounded border-slate-300 text-[#1976D2] focus:ring-[#1976D2] cursor-pointer"
                      />
                      <span>Chọn tất cả ({allStaffAttendeeNames.length})</span>
                    </label>
                  )}
                </div>
                <div className="max-h-32 overflow-y-auto p-2.5 bg-[#F4F7FB] dark:bg-slate-800/60 border border-[#DFE7F0] dark:border-slate-700 rounded-lg grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  {staffProfiles.map((s) => {
                    const checked = formAttendees.includes(s.fullName);
                    return (
                      <label key={`att-${s.userId}`} className="flex items-center gap-2 cursor-pointer text-[11px] hover:text-[#1976D2]">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => handleToggleAttendee(s.fullName)}
                          className="rounded border-slate-300 text-[#1976D2]"
                        />
                        <span className="truncate">{s.fullName}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div>
                <label className="block font-semibold text-[#263445] dark:text-slate-300 mb-1">Nội dung chuẩn bị họp (Agenda)</label>
                <textarea
                  rows={3}
                  value={formAgenda}
                  onChange={(e) => setFormAgenda(e.target.value)}
                  placeholder="- Kiểm điểm tình hình vận hành máy móc, vật tư tiêu hao&#10;- Phân công trực tuần tới & kiểm soát chất lượng ISO 15189"
                  className="w-full p-2.5 bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 text-[#263445] dark:text-slate-100 rounded-lg outline-none focus:border-[#1976D2]"
                />
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-[#DFE7F0] dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
                  className="px-4 py-2 bg-[#F4F7FB] dark:bg-slate-800 text-[#263445] dark:text-slate-300 border border-[#DFE7F0] dark:border-slate-700 rounded-lg font-semibold cursor-pointer"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-[#1976D2] hover:bg-[#155A9C] text-white rounded-lg font-semibold cursor-pointer"
                >
                  {editingMeetingId ? 'Lưu Thay Đổi' : 'Lưu Lịch Họp'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Minutes Modal */}
      {showMinutesModal && selectedMeeting && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 overflow-y-auto">
          <div className="bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-xl max-w-2xl w-full max-h-[92dvh] overflow-y-auto p-5 pb-safe sm:pb-5 space-y-4 shadow-xl border border-[#DFE7F0] dark:border-slate-800">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-base font-bold text-[#263445] dark:text-white">
                {isEditingMinutes ? '✏️ Chỉnh Sửa Biên Bản Cuộc Họp' : '📝 Lập Biên Bản Cuộc Họp & Giao Nhiệm Vụ'}
              </h3>
              <button
                type="button"
                aria-label="Đóng cửa sổ"
                onClick={() => setShowMinutesModal(false)}
                className="min-w-[40px] min-h-[40px] md:min-w-0 md:min-h-0 flex items-center justify-center p-1 rounded-lg text-[#718096] hover:text-[#263445] cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-[#718096] dark:text-slate-400">Cuộc họp: <strong className="text-[#263445] dark:text-slate-200">{selectedMeeting.title}</strong></p>

            <form onSubmit={handleSaveMinutes} className="space-y-4 text-xs">
              <div>
                <label className="block font-semibold text-[#263445] dark:text-slate-300 mb-1">Nội dung thảo luận chính (mỗi dòng 1 ý):</label>
                <textarea
                  rows={8}
                  required
                  placeholder="KTV báo cáo tình trạng máy MSCT..."
                  value={discussionInput}
                  onChange={e => setDiscussionInput(e.target.value)}
                  className="w-full min-h-[190px] p-3 leading-relaxed resize-y bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 text-[#263445] dark:text-slate-100 rounded-lg outline-none focus:ring-2 focus:ring-[#1976D2]/30 focus:border-[#1976D2]"
                />
              </div>

              <div>
                <label className="block font-semibold text-[#263445] dark:text-slate-300 mb-1">Kết luận chỉ đạo của Chủ trì (mỗi dòng 1 ý):</label>
                <textarea
                  rows={3}
                  required
                  placeholder="Thống nhất xin gia hạn giấy phép an toàn bức xạ..."
                  value={conclusionsInput}
                  onChange={e => setConclusionsInput(e.target.value)}
                  className="w-full min-h-[78px] p-3 leading-relaxed resize-y bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 text-[#263445] dark:text-slate-100 rounded-lg outline-none focus:ring-2 focus:ring-[#1976D2]/30 focus:border-[#1976D2]"
                />
              </div>

              {/* Action Item Creator Inside Modal */}
              <div className="p-3 bg-[#F4F7FB] dark:bg-slate-800/60 rounded-lg border border-[#DFE7F0] dark:border-slate-700 space-y-2">
                <label className="block font-bold text-[#263445] dark:text-slate-200">Giao việc cho nhân sự sau họp:</label>
                <input
                  type="text"
                  placeholder="Tên công việc..."
                  value={actionTitle}
                  onChange={e => setActionTitle(e.target.value)}
                  className="w-full p-2 bg-white dark:bg-slate-900 border border-[#DFE7F0] dark:border-slate-700 text-[#263445] dark:text-slate-100 rounded-lg outline-none focus:border-[#1976D2]"
                />
                <div className="grid grid-cols-2 gap-2">
                  <SearchableCombobox
                    value={actionAssignee || staffProfiles[0]?.fullName || ''}
                    onChange={setActionAssignee}
                    options={assigneeComboboxOptions}
                    allowEmpty={false}
                    dropdownPlacement="top"
                    placeholder="Nhập ký tự để tìm nhân viên..."
                    noResultsLabel={
                      staffProfiles.length === 0
                        ? 'Chưa có nhân viên đang hoạt động'
                        : 'Không tìm thấy nhân viên phù hợp'
                    }
                    inputClassName="!text-xs !py-2 !bg-white dark:!bg-slate-900 !border-[#DFE7F0] dark:!border-slate-700 !rounded-lg"
                  />
                  <button
                    type="button"
                    onClick={handleAddActionItem}
                    className="p-2 bg-[#155A9C] dark:bg-slate-800 text-white rounded-lg font-semibold hover:bg-[#1976D2] dark:hover:bg-slate-700 transition-all cursor-pointer"
                  >
                    + Thêm Nhiệm Vụ
                  </button>
                </div>

                {actionList.length > 0 && (
                  <div className="pt-2 space-y-1">
                    {actionList.map((a, i) => {
                      const isConvertedTask = a.status === 'Đã giao thành task' || Boolean(a.createdTaskId);
                      return (
                        <div
                          key={a.id || i}
                          className="text-[11px] bg-white dark:bg-slate-900 p-2 rounded border border-[#DFE7F0] dark:border-slate-700 font-medium text-[#263445] dark:text-slate-200 flex items-center justify-between gap-2"
                        >
                          <span className="min-w-0 truncate">
                            • {a.taskTitle} (Giao: {a.assigneeName})
                          </span>
                          {isConvertedTask ? (
                            <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 shrink-0">
                              Đã giao task
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => handleRemoveActionItem(i)}
                              title="Xóa nhiệm vụ này"
                              className="p-0.5 rounded text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 shrink-0 cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-[#DFE7F0] dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowMinutesModal(false)}
                  className="px-4 py-2 bg-[#F4F7FB] dark:bg-slate-800 text-[#263445] dark:text-slate-300 border border-[#DFE7F0] dark:border-slate-700 rounded-lg font-semibold hover:bg-[#DFE7F0]/60 dark:hover:bg-slate-700 transition-all cursor-pointer"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-[#1976D2] text-white rounded-lg font-semibold hover:bg-[#155A9C] transition-all cursor-pointer"
                >
                  {isEditingMinutes ? 'Lưu Thay Đổi' : 'Lưu Biên Bản Họp'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* Delete Meeting Confirmation Modal */}
      {confirmDeleteMeeting && (
        <div
          className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs z-50 flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={() => setConfirmDeleteMeeting(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-xl max-w-md w-full max-h-[92dvh] overflow-y-auto p-5 pb-safe sm:pb-5 space-y-4 shadow-xl border border-[#DFE7F0] dark:border-slate-800"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="p-2.5 rounded-full bg-rose-50 dark:bg-rose-950/60 text-rose-600 dark:text-rose-400 shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-bold text-[#263445] dark:text-white">
                  Xóa cuộc họp khỏi danh sách?
                </h3>
                <p className="text-xs text-[#718096] dark:text-slate-400">
                  Cuộc họp <strong className="text-[#263445] dark:text-slate-200">{confirmDeleteMeeting.title}</strong> ({confirmDeleteMeeting.date}) cùng biên bản gắn kèm sẽ bị xóa vĩnh viễn.
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-[#DFE7F0] dark:border-slate-800">
              <button
                type="button"
                onClick={() => setConfirmDeleteMeeting(null)}
                className="min-h-[42px] md:min-h-0 px-4 py-2 bg-[#F4F7FB] dark:bg-slate-800 text-[#263445] dark:text-slate-300 border border-[#DFE7F0] dark:border-slate-700 rounded-lg text-xs font-semibold cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteMeeting}
                className="min-h-[42px] md:min-h-0 px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-semibold cursor-pointer"
              >
                Xác nhận xóa
              </button>
            </div>
          </div>
        </div>
      )}

      {/* AI Detailed Meeting Minutes Modal */}
      {showAiReportModal && selectedMeeting && (
        <div
          className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 overflow-y-auto"
          onClick={() => setShowAiReportModal(false)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-xl max-w-4xl w-full max-h-[92dvh] flex flex-col shadow-xl border border-[#DFE7F0] dark:border-slate-800 overflow-hidden pb-safe sm:pb-0"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="px-5 py-4 border-b border-[#DFE7F0] dark:border-slate-800 flex items-center justify-between gap-3 bg-[#F4F7FB] dark:bg-slate-800/60 shrink-0">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-[#155A9C] dark:text-blue-300 text-sm font-bold">
                  <Sparkles className="w-4 h-4 shrink-0" />
                  <span className="truncate">Biên Bản Chi Tiết Cuộc Họp (AI)</span>
                </div>
                <p className="text-xs text-[#718096] dark:text-slate-400 truncate mt-0.5">
                  Cuộc họp: <strong className="text-[#263445] dark:text-slate-200">{selectedMeeting.title}</strong> ({formatDateVN(selectedMeeting.date, selectedMeeting.date)})
                </p>
              </div>
              <button
                type="button"
                aria-label="Đóng cửa sổ"
                onClick={() => setShowAiReportModal(false)}
                className="min-w-[40px] min-h-[40px] md:min-w-0 md:min-h-0 flex items-center justify-center p-1.5 rounded-lg text-[#718096] hover:text-[#263445] dark:hover:text-white cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 overflow-y-auto space-y-4 text-xs flex-1">
              {/* Detected Period & Live Technique Stats Strip */}
              {(aiReportDraft || aiReportPreviewStats) && (
                <div className="p-3.5 rounded-xl bg-[#EAF4FF]/70 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900/60 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <div className="text-xs font-bold text-[#155A9C] dark:text-blue-300 flex items-center gap-1.5">
                        <BarChart3 className="w-3.5 h-3.5" />
                        <span>
                          Kỳ số liệu kỹ thuật: {aiReportDraft?.periodLabel || aiReportPreviewStats?.periodLabel}
                        </span>
                      </div>
                      <p className="text-[11px] text-[#263445] dark:text-slate-300">
                        {aiReportDraft?.periodReason || aiReportPreviewStats?.periodReason}
                      </p>
                    </div>
                  </div>
                  {(() => {
                    const snap = aiReportDraft?.statsSnapshot || aiReportPreviewStats;
                    if (!snap) return null;
                    return (
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-[#DFE7F0] dark:border-slate-800">
                          <div className="text-[10px] font-bold uppercase text-[#718096] dark:text-slate-400">Tổng lượt kỹ thuật</div>
                          <div className="text-base font-extrabold text-[#263445] dark:text-white tabular-nums mt-0.5">
                            {snap.totalCases.toLocaleString('vi-VN')}
                            {typeof snap.diffPercentage === 'number' && (
                              <span
                                className={`ml-1.5 text-[11px] font-bold ${
                                  snap.diffPercentage >= 0 ? 'text-emerald-600' : 'text-rose-600'
                                }`}
                              >
                                ({snap.diffPercentage >= 0 ? '+' : ''}
                                {snap.diffPercentage}%)
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-[#DFE7F0] dark:border-slate-800">
                          <div className="text-[10px] font-bold uppercase text-[#718096] dark:text-slate-400">Bảo hiểm y tế (BH)</div>
                          <div className="text-base font-extrabold text-[#1976D2] dark:text-blue-400 tabular-nums mt-0.5">
                            {snap.bhytCases.toLocaleString('vi-VN')}
                          </div>
                        </div>
                        <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-[#DFE7F0] dark:border-slate-800">
                          <div className="text-[10px] font-bold uppercase text-[#718096] dark:text-slate-400">Nhân dân (ND)</div>
                          <div className="text-base font-extrabold text-amber-600 dark:text-amber-400 tabular-nums mt-0.5">
                            {snap.nhanDanCases.toLocaleString('vi-VN')}
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              )}

              {aiReportLoading && (
                <div className="py-12 flex flex-col items-center justify-center text-center space-y-3">
                  <RefreshCw className="w-7 h-7 text-[#1976D2] animate-spin" />
                  <div className="space-y-1">
                    <p className="text-sm font-bold text-[#263445] dark:text-white">
                      AI đang tổng hợp biên bản chi tiết cuộc họp...
                    </p>
                    <p className="text-xs text-[#718096] dark:text-slate-400">
                      Đang kết hợp nội dung thảo luận, kết luận chỉ đạo và bảng số liệu chi tiết các kỹ thuật thực hiện.
                    </p>
                  </div>
                </div>
              )}

              {!aiReportLoading && aiReportError && (
                <div className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 space-y-2">
                  <div className="flex items-center gap-2 font-bold text-xs">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>Không thể tạo biên bản chi tiết bằng AI</span>
                  </div>
                  <p className="text-xs">{aiReportError}</p>
                  <button
                    type="button"
                    onClick={() => void runGenerateAiDetailedMinutes(selectedMeeting)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" /> Thử lại
                  </button>
                </div>
              )}

              {!aiReportLoading && aiReportDraft && (
                <>
                  {/* View Switcher */}
                  <div className="flex items-center gap-2 border-b border-[#DFE7F0] dark:border-slate-800 pb-2">
                    <button
                      type="button"
                      onClick={() => setAiModalTab('document')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition-colors ${
                        aiModalTab === 'document'
                          ? 'bg-[#1976D2] text-white'
                          : 'bg-[#F4F7FB] dark:bg-slate-800 text-[#263445] dark:text-slate-300 hover:bg-[#EAF4FF]'
                      }`}
                    >
                      📄 Toàn văn biên bản chi tiết
                    </button>
                    <button
                      type="button"
                      onClick={() => setAiModalTab('stats')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition-colors ${
                        aiModalTab === 'stats'
                          ? 'bg-[#1976D2] text-white'
                          : 'bg-[#F4F7FB] dark:bg-slate-800 text-[#263445] dark:text-slate-300 hover:bg-[#EAF4FF]'
                      }`}
                    >
                      📊 Chi tiết các kỹ thuật thực hiện ({aiReportDraft.statsSnapshot?.techniques.length || 0})
                    </button>
                  </div>

                  {aiModalTab === 'document' ? (
                    <div className="space-y-3">
                      <div className="p-4 rounded-xl bg-[#F4F7FB] dark:bg-slate-800/50 border border-[#DFE7F0] dark:border-slate-700 space-y-3">
                        <div>
                          <div className="text-[11px] font-bold uppercase text-[#155A9C] dark:text-blue-400">
                            Tóm tắt điều hành
                          </div>
                          <p className="text-xs text-[#263445] dark:text-slate-200 leading-relaxed mt-1">
                            {aiReportDraft.executiveOverview}
                          </p>
                        </div>
                        <div className="pt-2.5 border-t border-[#DFE7F0] dark:border-slate-700/60">
                          <div className="text-[11px] font-bold uppercase text-[#155A9C] dark:text-blue-400">
                            Phân tích số liệu chuyên môn
                          </div>
                          <p className="text-xs text-[#263445] dark:text-slate-200 leading-relaxed mt-1 whitespace-pre-line">
                            {aiReportDraft.professionalStatsAnalysis}
                          </p>
                        </div>
                      </div>

                      <div className="p-5 rounded-xl bg-white dark:bg-slate-950 border border-[#DFE7F0] dark:border-slate-800 shadow-2xs">
                        <div className="whitespace-pre-wrap leading-relaxed text-[13px] text-[#1E293B] dark:text-slate-100 font-sans">
                          {sanitizeLegacyMeetingPreviewText(
                            aiReportDraft.fullDocumentText,
                            selectedMeeting.attendees.length
                          )}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {aiReportDraft.statsSnapshot && aiReportDraft.statsSnapshot.byCategory.length > 0 && (
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                          {aiReportDraft.statsSnapshot.byCategory.map((cat) => (
                            <div
                              key={cat.category}
                              className="p-2.5 rounded-lg bg-[#F4F7FB] dark:bg-slate-800/60 border border-[#DFE7F0] dark:border-slate-700"
                            >
                              <div className="text-[11px] font-bold text-[#155A9C] dark:text-blue-300 truncate">
                                {cat.category}
                              </div>
                              <div className="text-sm font-extrabold text-[#263445] dark:text-white tabular-nums mt-0.5">
                                {cat.total.toLocaleString('vi-VN')} <span className="text-[11px] font-semibold text-[#1976D2]">({cat.sharePct}%)</span>
                              </div>
                              <div className="text-[10px] text-[#718096] dark:text-slate-400">
                                BH: {cat.bh.toLocaleString('vi-VN')} · ND: {cat.nd.toLocaleString('vi-VN')}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      <div className="overflow-x-auto rounded-xl border border-[#DFE7F0] dark:border-slate-700">
                        <table className="w-full text-xs text-left border-collapse">
                          <thead>
                            <tr className="bg-[#F4F7FB] dark:bg-slate-800 text-[#263445] dark:text-slate-200 font-bold border-b border-[#DFE7F0] dark:border-slate-700">
                              <th className="px-3 py-2 w-10 text-center">STT</th>
                              <th className="px-3 py-2">Bộ phận</th>
                              <th className="px-3 py-2">Tên kỹ thuật thực hiện</th>
                              <th className="px-3 py-2 text-right">BHYT</th>
                              <th className="px-3 py-2 text-right">Nhân dân</th>
                              <th className="px-3 py-2 text-right">Tổng</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[#DFE7F0] dark:divide-slate-800">
                            {(aiReportDraft.statsSnapshot?.techniques || []).length === 0 ? (
                              <tr>
                                <td colSpan={6} className="px-4 py-6 text-center text-[#718096] dark:text-slate-400">
                                  Chưa ghi nhận lượt kỹ thuật nào được đồng bộ trong kỳ {aiReportDraft.periodLabel}.
                                </td>
                              </tr>
                            ) : (
                              (aiReportDraft.statsSnapshot?.techniques || []).map((t, idx) => (
                                <tr key={`${t.category}-${t.name}-${idx}`} className="hover:bg-[#F4F7FB]/70 dark:hover:bg-slate-800/40">
                                  <td className="px-3 py-2 text-center text-[#718096] tabular-nums">{idx + 1}</td>
                                  <td className="px-3 py-2 font-medium text-[#155A9C] dark:text-blue-300">{t.category}</td>
                                  <td className="px-3 py-2 font-semibold text-[#263445] dark:text-slate-100">{t.name}</td>
                                  <td className="px-3 py-2 text-right tabular-nums">{t.bh.toLocaleString('vi-VN')}</td>
                                  <td className="px-3 py-2 text-right tabular-nums">{t.nd.toLocaleString('vi-VN')}</td>
                                  <td className="px-3 py-2 text-right font-bold tabular-nums text-[#263445] dark:text-white">{t.total.toLocaleString('vi-VN')}</td>
                                </tr>
                              ))
                            )}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Modal Footer */}
            <div className="px-5 py-3.5 border-t border-[#DFE7F0] dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 bg-[#F4F7FB] dark:bg-slate-800/60 shrink-0">
              <button
                type="button"
                disabled={aiReportLoading}
                onClick={() => void runGenerateAiDetailedMinutes(selectedMeeting)}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-[#155A9C] dark:text-blue-300 hover:bg-[#EAF4FF] dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${aiReportLoading ? 'animate-spin' : ''}`} />
                Tạo lại (AI)
              </button>

              <div className="flex flex-wrap items-center gap-2">
                {aiReportDraft && (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleCopyAiDocument()}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-[#263445] dark:text-slate-200 hover:bg-[#F4F7FB] dark:hover:bg-slate-800 cursor-pointer"
                    >
                      {copiedAiDoc ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedAiDoc ? 'Đã sao chép' : 'Sao chép'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDownloadAiWordDoc(selectedMeeting, aiReportDraft)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-[#263445] dark:text-slate-200 hover:bg-[#F4F7FB] dark:hover:bg-slate-800 cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Tải file Word (.doc)
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveAiDetailedReportToMeeting}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold cursor-pointer"
                    >
                      Lưu vào biên bản
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setShowAiReportModal(false)}
                  className="px-3.5 py-2 rounded-lg bg-white dark:bg-slate-900 border border-[#DFE7F0] dark:border-slate-700 text-xs font-semibold text-[#263445] dark:text-slate-300 cursor-pointer"
                >
                  Đóng
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
