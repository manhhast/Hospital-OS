import React, { useState, useEffect, useMemo } from 'react';
import { 
  Users, Calendar, Clock, FileText, CheckCircle2, Plus, ArrowRight, 
  Send, ListTodo, AlertCircle, Bookmark, MessageSquare, X, Edit3
} from 'lucide-react';
import { storageService } from '../../services/storageService';
import { MeetingItem, MeetingMinutes, MeetingActionItem, TaskItem, StaffProfile } from '../../types/hospital';
import { filterActiveStaffProfiles } from '../../utils/staffStatus';
import { getTodayISODateVN } from '../../utils/dateUtils';
import { findDepartmentIdByName, findStaffOrUserIdByName } from '../../utils/entityLinking';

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

export const MeetingManagementView: React.FC<MeetingManagementViewProps> = ({ onShowToast }) => {
  const [meetings, setMeetings] = useState<MeetingItem[]>([]);
  const [selectedMeeting, setSelectedMeeting] = useState<MeetingItem | null>(null);
  const [staffProfiles, setStaffProfiles] = useState<StaffProfile[]>([]);
  
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [editingMeetingId, setEditingMeetingId] = useState<string | null>(null);
  const [showMinutesModal, setShowMinutesModal] = useState(false);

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
  const [actionAssignee, setActionAssignee] = useState('ThS. BS. Nguyễn Hoài Nam');
  const [actionDueDate, setActionDueDate] = useState('');
  const [actionList, setActionList] = useState<MeetingActionItem[]>([]);

  useEffect(() => {
    const loadData = () => {
      const list = storageService.getMeetingItems();
      setMeetings(list);
      setStaffProfiles(filterActiveStaffProfiles(storageService.getStaffProfiles()));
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
    setEditingMeetingId(null);
    setFormTitle('');
    setFormCategory('Giao ban khoa');
    setFormDate(getTodayISODateVN());
    setFormTime('07:30 - 08:30');
    setFormLocation('Phòng Giao ban Khoa Cận Lâm Sàng');
    setFormChairperson(staffProfiles[0]?.fullName || currentUser.name);
    setFormSecretary(currentUser.name);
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

  const handleToggleAttendee = (fullName: string) => {
    setFormAttendees((prev) =>
      prev.includes(fullName) ? prev.filter((n) => n !== fullName) : [...prev, fullName]
    );
  };

  const handleAddActionItem = () => {
    if (!actionTitle) return;
    const item: MeetingActionItem = {
      id: `ACT-${Date.now()}`,
      taskTitle: actionTitle,
      assigneeName: actionAssignee,
      dueDate: actionDueDate || new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
      priority: 'Cao',
      status: 'Chưa giao'
    };
    setActionList([...actionList, item]);
    setActionTitle('');
  };

  const handleSaveMinutes = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedMeeting) return;

    const minutes: MeetingMinutes = {
      id: `MIN-${Date.now()}`,
      summary: minutesSummary || 'Biên bản ghi nhận đầy đủ các nội dung thảo luận và kết luận chỉ đạo của Chủ trì.',
      keyDiscussions: discussionInput ? discussionInput.split('\n') : ['Thảo luận chuyên môn và kế hoạch bảo trì.'],
      conclusions: conclusionsInput ? conclusionsInput.split('\n') : ['Chủ trì thống nhất phê duyệt các nội dung báo cáo.'],
      actionItems: actionList,
      recordedBy: storageService.getCurrentUser().name,
      approvedBy: selectedMeeting.chairperson
    };

    const updated = storageService.saveMeetingMinutes(selectedMeeting.id, minutes);
    if (updated) setSelectedMeeting(updated);
    setShowMinutesModal(false);
    onShowToast?.('Biên bản cuộc họp', 'Đã lưu biên bản cuộc họp thành công!', 'success');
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
                <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                  m.status === 'Đã hoàn thành' ? 'bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300' : m.status === 'Hủy' ? 'bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300' : 'bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300'
                }`}>
                  {m.status}
                </span>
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
                <div className="flex items-center justify-between gap-2">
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
                <div className="flex items-center justify-between">
                  <h3 className="font-bold text-[#263445] dark:text-white text-sm flex items-center gap-1.5">
                    <FileText className="w-4 h-4 text-[#1976D2] dark:text-blue-400" /> Biên Bản Cuộc Họp & Giao Việc
                  </h3>
                  {!selectedMeeting.minutes && (
                    <button
                      onClick={() => {
                        setMinutesSummary('');
                        setActionList([]);
                        setShowMinutesModal(true);
                      }}
                      className="px-3 py-1.5 bg-[#1976D2] hover:bg-[#155A9C] text-white rounded-lg text-xs font-semibold transition-all cursor-pointer"
                    >
                      + Lập Biên Bản Họp
                    </button>
                  )}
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
                    <p className="text-xs text-[#718096] dark:text-slate-400">Chưa có biên bản cuộc họp. Bấm nút bên trên để ghi nhận biên bản và giao việc.</p>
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
          className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs z-50 flex items-center justify-center p-4 overflow-y-auto"
          onClick={() => setShowCreateModal(false)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-xl max-w-2xl w-full max-h-[92vh] overflow-y-auto p-5 space-y-4 shadow-xl border border-[#DFE7F0] dark:border-slate-800"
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
                onClick={() => setShowCreateModal(false)}
                className="p-1 rounded-lg text-[#718096] hover:text-[#263445] cursor-pointer"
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
                  <select
                    value={formChairperson}
                    onChange={(e) => setFormChairperson(e.target.value)}
                    className="w-full p-2.5 bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 rounded-lg outline-none"
                  >
                    <option value="">-- Chọn người chủ trì --</option>
                    {staffProfiles.map((s) => (
                      <option key={`chair-${s.userId}`} value={s.fullName}>
                        {s.fullName} ({s.title})
                      </option>
                    ))}
                    {formChairperson && !staffProfiles.some((s) => s.fullName === formChairperson) && (
                      <option value={formChairperson}>{formChairperson}</option>
                    )}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-[#263445] dark:text-slate-300 mb-1">Thư ký ghi biên bản</label>
                  <select
                    value={formSecretary}
                    onChange={(e) => setFormSecretary(e.target.value)}
                    className="w-full p-2.5 bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 rounded-lg outline-none"
                  >
                    <option value="">-- Chọn thư ký --</option>
                    {staffProfiles.map((s) => (
                      <option key={`sec-${s.userId}`} value={s.fullName}>
                        {s.fullName} ({s.title})
                      </option>
                    ))}
                    {formSecretary && !staffProfiles.some((s) => s.fullName === formSecretary) && (
                      <option value={formSecretary}>{formSecretary}</option>
                    )}
                  </select>
                </div>
              </div>

              <div>
                <label className="block font-semibold text-[#263445] dark:text-slate-300 mb-1">
                  Thành phần tham dự ({formAttendees.length} người được chọn)
                </label>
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
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-xl max-w-lg w-full p-5 space-y-4 shadow-xl border border-[#DFE7F0] dark:border-slate-800">
            <h3 className="text-base font-bold text-[#263445] dark:text-white">📝 Lập Biên Bản Cuộc Họp & Giao Nhiệm Vụ</h3>
            <p className="text-xs text-[#718096] dark:text-slate-400">Cuộc họp: <strong className="text-[#263445] dark:text-slate-200">{selectedMeeting.title}</strong></p>

            <form onSubmit={handleSaveMinutes} className="space-y-4 text-xs">
              <div>
                <label className="block font-semibold text-[#263445] dark:text-slate-300 mb-1">Nội dung thảo luận chính (mỗi dòng 1 ý):</label>
                <textarea
                  rows={2}
                  required
                  placeholder="KTV báo cáo tình trạng máy MSCT..."
                  value={discussionInput}
                  onChange={e => setDiscussionInput(e.target.value)}
                  className="w-full p-2.5 bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 text-[#263445] dark:text-slate-100 rounded-lg outline-none focus:ring-2 focus:ring-[#1976D2]/30 focus:border-[#1976D2]"
                />
              </div>

              <div>
                <label className="block font-semibold text-[#263445] dark:text-slate-300 mb-1">Kết luận chỉ đạo của Chủ trì (mỗi dòng 1 ý):</label>
                <textarea
                  rows={2}
                  required
                  placeholder="Thống nhất xin gia hạn giấy phép an toàn bức xạ..."
                  value={conclusionsInput}
                  onChange={e => setConclusionsInput(e.target.value)}
                  className="w-full p-2.5 bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 text-[#263445] dark:text-slate-100 rounded-lg outline-none focus:ring-2 focus:ring-[#1976D2]/30 focus:border-[#1976D2]"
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
                  <select
                    value={actionAssignee}
                    onChange={e => setActionAssignee(e.target.value)}
                    className="p-2 bg-white dark:bg-slate-900 border border-[#DFE7F0] dark:border-slate-700 text-[#263445] dark:text-slate-100 rounded-lg outline-none focus:border-[#1976D2]"
                  >
                    {staffProfiles.map((s) => (
                      <option key={`act-${s.userId}`} value={s.fullName}>{s.fullName}</option>
                    ))}
                    {actionAssignee && !staffProfiles.some((s) => s.fullName === actionAssignee) && (
                      <option value={actionAssignee}>{actionAssignee}</option>
                    )}
                  </select>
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
                    {actionList.map((a, i) => (
                      <div key={i} className="text-[11px] bg-white dark:bg-slate-900 p-2 rounded border border-[#DFE7F0] dark:border-slate-700 font-medium text-[#263445] dark:text-slate-200">
                        • {a.taskTitle} (Giao: {a.assigneeName})
                      </div>
                    ))}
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
                  Lưu Biên Bản Họp
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
