import React, { useEffect, useMemo, useState } from 'react';
import { UserCheck, Search, CheckCircle2, Unlink, RefreshCw } from 'lucide-react';
import { StaffProfile, User } from '../../types/hospital';
import { storageService } from '../../services/storageService';
import { postgresSyncService } from '../../services/postgresSyncService';
import { aiService } from '../../services/aiService';
import { normalizeRbacText } from '../../utils/rbac';

interface AdminStaffLinkPanelProps {
  onShowToast?: (
    title: string,
    message: string,
    type: 'success' | 'error' | 'warning' | 'info'
  ) => void;
  onSaved?: (linkedStaff: StaffProfile | null) => void | Promise<void>;
  /**
   * "card" renders as a standalone single-elevation card (SettingsView, UserManagementView).
   * "embedded" renders with clean hairline dividers inside another section (TelegramSettingsView Section 2A) to avoid card-in-card nesting.
   */
  variant?: 'card' | 'embedded';
  showTelegramHint?: boolean;
}

export const AdminStaffLinkPanel: React.FC<AdminStaffLinkPanelProps> = ({
  onShowToast,
  onSaved,
  variant = 'card',
  showTelegramHint = false,
}) => {
  const [currentUser, setCurrentUser] = useState<User>(() => storageService.getCurrentUser());
  const [staffProfiles, setStaffProfiles] = useState<StaffProfile[]>(() =>
    storageService.getStaffProfiles()
  );
  const [selectedStaffId, setSelectedStaffId] = useState<string>(
    () => storageService.getCurrentUser()?.linkedStaffUserId || ''
  );
  const [staffQuery, setStaffQuery] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    const syncFromStore = () => {
      const nextUser = storageService.getCurrentUser();
      setCurrentUser(nextUser);
      setStaffProfiles(storageService.getStaffProfiles());
      setSelectedStaffId(nextUser?.linkedStaffUserId || '');
    };
    const unsub = storageService.subscribe(syncFromStore);
    return () => unsub();
  }, []);

  const currentLinkedProfile = useMemo(() => {
    if (!currentUser?.linkedStaffUserId) return undefined;
    return staffProfiles.find((s) => s.userId === currentUser.linkedStaffUserId);
  }, [currentUser?.linkedStaffUserId, staffProfiles]);

  const sortedProfiles = useMemo(() => {
    const active = staffProfiles.filter((s) => s.status !== 'Inactive');
    const pool = [...active];
    if (currentLinkedProfile && !pool.some((s) => s.userId === currentLinkedProfile.userId)) {
      pool.unshift(currentLinkedProfile);
    }
    return pool.sort((a, b) => a.fullName.localeCompare(b.fullName, 'vi'));
  }, [staffProfiles, currentLinkedProfile]);

  const filteredProfiles = useMemo(() => {
    const q = normalizeRbacText(staffQuery);
    if (!q) return sortedProfiles;
    return sortedProfiles.filter((s) => {
      const hay = normalizeRbacText(
        `${s.fullName} ${s.userId} ${s.title} ${s.departmentSection} ${s.room || ''}`
      );
      return hay.includes(q) || s.userId === selectedStaffId;
    });
  }, [sortedProfiles, staffQuery, selectedStaffId]);

  const selectedProfile = useMemo(
    () => staffProfiles.find((s) => s.userId === selectedStaffId),
    [staffProfiles, selectedStaffId]
  );

  const isDirty = (selectedStaffId || '') !== (currentUser?.linkedStaffUserId || '');
  const isAdminAccount = currentUser.role === 'Admin' || currentUser.id === 'USR-ADMIN';

  const commitLinkedStaff = async (nextStaffUserId: string) => {
    if (isSaving) return;
    setIsSaving(true);
    try {
      const latestUsers = storageService.getUsers();
      const baseUser = latestUsers.find((u) => u.id === currentUser.id) || currentUser;
      const cleanId = nextStaffUserId.trim() || undefined;
      const updatedUser: User = {
        ...baseUser,
        linkedStaffUserId: cleanId,
      };
      storageService.saveUser(updatedUser);
      const nextCurrent = storageService.getCurrentUser();
      setCurrentUser(nextCurrent);
      setSelectedStaffId(cleanId || '');

      if (postgresSyncService.isActiveBackend()) {
        await postgresSyncService.flushPendingSync().catch(() => {});
      }
      await aiService.syncContextNow().catch(() => false);

      const matched = cleanId
        ? staffProfiles.find((s) => s.userId === cleanId) || null
        : null;

      await onSaved?.(matched);

      onShowToast?.(
        matched ? 'Đã gắn tài khoản với hồ sơ nhân viên' : 'Đã gỡ liên kết hồ sơ nhân viên',
        matched
          ? `Tài khoản ${baseUser.name} giữ nguyên toàn quyền và đồng thời gắn danh tính cá nhân là ${matched.fullName} (${matched.title}${matched.room ? ` · ${matched.room}` : ''}).`
          : `Tài khoản ${baseUser.name} đã trở về chế độ mặc định không gắn hồ sơ nhân viên.`,
        'success'
      );
    } catch (err) {
      onShowToast?.(
        'Không thể cập nhật liên kết nhân sự',
        err instanceof Error ? err.message : String(err),
        'error'
      );
    } finally {
      setIsSaving(false);
    }
  };

  const wrapperClass =
    variant === 'embedded'
      ? 'pb-4 border-b border-[#DFE7F0] dark:border-slate-800 space-y-3'
      : 'bg-white dark:bg-slate-900 rounded-xl p-4 sm:p-5 border border-[#DFE7F0] dark:border-slate-800 shadow-xs space-y-3.5';

  return (
    <div className={wrapperClass}>
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-[#EAF4FF] dark:bg-blue-950/60 border border-[#1976D2]/25 dark:border-blue-800 flex items-center justify-center shrink-0">
            <UserCheck className="w-4 h-4 text-[#1976D2] dark:text-blue-400" />
          </div>
          <div className="min-w-0">
            <h4 className="text-xs sm:text-sm font-bold text-[#263445] dark:text-white">
              Gắn Tài Khoản Đang Đăng Nhập Với Hồ Sơ Nhân Viên
            </h4>
            <p className="text-[11px] text-[#718096] dark:text-slate-400 mt-0.5 leading-relaxed">
              Giữ nguyên toàn quyền {isAdminAccount ? 'Quản trị hệ thống (Admin)' : currentUser.role}, đồng thời giúp Trợ lý AI, bảng Chấm công / Phép năm và Telegram Bot nhận diện chính xác dữ liệu &ldquo;của tôi&rdquo; theo tên nhân viên đã chọn.
            </p>
          </div>
        </div>

        <div className="text-[11px] font-semibold shrink-0 tabular-nums">
          {currentLinkedProfile ? (
            <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span>Đang gắn: {currentLinkedProfile.fullName}</span>
            </span>
          ) : (
            <span className="text-amber-700 dark:text-amber-400">Chưa gắn hồ sơ nhân viên</span>
          )}
        </div>
      </div>

      {/* Unboxed identity summary strip */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-[#718096] dark:text-slate-400">
        <span>
          Tài khoản Web:{' '}
          <strong className="text-[#263445] dark:text-slate-200">{currentUser.name}</strong>
          {' · '}
          <span className="font-mono">{currentUser.id}</span>
        </span>
        <span aria-hidden="true">·</span>
        {currentLinkedProfile ? (
          <span>
            Hồ sơ gắn kết:{' '}
            <strong className="text-[#155A9C] dark:text-blue-300">
              {currentLinkedProfile.fullName}
            </strong>
            {' · '}
            {currentLinkedProfile.title}
            {currentLinkedProfile.departmentSection
              ? ` · ${currentLinkedProfile.departmentSection}`
              : ''}
            {currentLinkedProfile.room ? ` (${currentLinkedProfile.room})` : ''}
          </span>
        ) : (
          <span>
            Chưa gắn tên nhân viên cụ thể — câu hỏi &ldquo;của tôi&rdquo; hiện nhận diện theo tên tài khoản.
          </span>
        )}
      </div>

      {showTelegramHint && isAdminAccount && !currentLinkedProfile && (
        <div className="px-3 py-2 rounded-lg bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 text-[11px] text-amber-900 dark:text-amber-200 leading-relaxed">
          Nếu bạn dùng tài khoản Admin để nhắn với Bot Telegram (ví dụ hỏi phép năm, bảng chấm công của bản thân), hãy chọn tên nhân viên của bạn bên dưới và bấm <strong>Lưu gắn hồ sơ</strong> trước hoặc sau khi xác thực OTP.
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-2.5 items-center">
        <div className="lg:col-span-4 relative">
          <Search className="w-3.5 h-3.5 text-[#718096] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={staffQuery}
            onChange={(e) => setStaffQuery(e.target.value)}
            placeholder="Tìm tên, phòng hoặc mã NV..."
            aria-label="Tìm nhanh hồ sơ nhân viên để gắn với tài khoản"
            className="w-full pl-8 pr-3 py-2 text-xs bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 rounded-lg text-[#263445] dark:text-slate-100 outline-none focus:ring-2 focus:ring-[#1976D2]/25 focus:border-[#1976D2]"
          />
        </div>

        <div className="lg:col-span-5">
          <select
            value={selectedStaffId}
            onChange={(e) => setSelectedStaffId(e.target.value)}
            aria-label="Chọn hồ sơ nhân viên gắn với tài khoản hiện tại"
            className="w-full px-3 py-2 text-xs bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 rounded-lg text-[#263445] dark:text-slate-100 font-medium outline-none focus:ring-2 focus:ring-[#1976D2]/25 focus:border-[#1976D2]"
          >
            <option value="">-- Không gắn hồ sơ nhân viên cụ thể --</option>
            {filteredProfiles.map((s) => (
              <option key={s.userId} value={s.userId}>
                {s.fullName} — {s.title}
                {s.departmentSection ? ` · ${s.departmentSection}` : ''}
                {s.room ? ` (${s.room})` : ''}
              </option>
            ))}
          </select>
        </div>

        <div className="lg:col-span-3 flex items-center gap-2 justify-start lg:justify-end">
          <button
            type="button"
            disabled={isSaving || (!isDirty && Boolean(selectedStaffId === (currentUser?.linkedStaffUserId || '')))}
            onClick={() => void commitLinkedStaff(selectedStaffId)}
            className="px-4 py-2 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
          >
            {isSaving ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <UserCheck className="w-3.5 h-3.5" />
            )}
            <span>
              {isSaving
                ? 'Đang lưu...'
                : selectedProfile
                  ? 'Lưu gắn hồ sơ'
                  : 'Cập nhật liên kết'}
            </span>
          </button>

          {currentUser?.linkedStaffUserId && (
            <button
              type="button"
              disabled={isSaving}
              onClick={() => void commitLinkedStaff('')}
              title="Gỡ liên kết hồ sơ nhân viên khỏi tài khoản hiện tại"
              className="px-3 py-2 rounded-lg bg-[#F4F7FB] hover:bg-rose-50 dark:bg-slate-800 dark:hover:bg-rose-950/40 text-[#263445] hover:text-rose-600 dark:text-slate-300 dark:hover:text-rose-400 border border-[#DFE7F0] dark:border-slate-700 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer disabled:opacity-45"
            >
              <Unlink className="w-3.5 h-3.5" />
              <span>Gỡ</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
