import React, { useEffect, useState } from 'react';
import {
  Check,
  Code2,
  Copy,
  ExternalLink,
  Link2,
  Loader2,
  Save,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { LeaveSheetAppsScriptConfigState } from '../../services/googleLeaveSheetService';
import {
  DEFAULT_SHARED_REPORT_SPREADSHEET_URL,
  RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE,
} from '../../utils/leaveGoogleSheetFormatter';
import { sanitizeExternalUrl } from '../../utils/safeUrl';

interface LeaveSheetAppsScriptModalProps {
  isOpen: boolean;
  config: LeaveSheetAppsScriptConfigState;
  targetSpreadsheetUrl?: string;
  onClose: () => void;
  onSaveUrl: (url: string) => Promise<void>;
}

export const LeaveSheetAppsScriptModal: React.FC<LeaveSheetAppsScriptModalProps> = ({
  isOpen,
  config,
  targetSpreadsheetUrl,
  onClose,
  onSaveUrl,
}) => {
  const [urlInput, setUrlInput] = useState<string>('');
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState<boolean>(false);
  const [showScriptCode, setShowScriptCode] = useState<boolean>(false);

  useEffect(() => {
    if (isOpen) {
      setUrlInput(config.appsScriptUrl || '');
      setErrorMsg(null);
      setCopiedCode(false);
    }
  }, [isOpen, config.appsScriptUrl]);

  if (!isOpen) return null;

  const safeSheetUrl = sanitizeExternalUrl(
    targetSpreadsheetUrl || DEFAULT_SHARED_REPORT_SPREADSHEET_URL,
    { fallback: DEFAULT_SHARED_REPORT_SPREADSHEET_URL }
  );

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setIsSaving(true);
    try {
      await onSaveUrl(urlInput);
      onClose();
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Không thể lưu URL Google Apps Script.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleCopyScript = async () => {
    try {
      await navigator.clipboard.writeText(RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2200);
    } catch {
      // Ignore clipboard write errors in restricted contexts
    }
  };

  return (
    <div
      className="fixed inset-0 z-[95] flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="leave-sheet-apps-script-title"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl max-h-[92dvh] flex flex-col bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-xl shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3.5 bg-[#0F355B] dark:bg-[#0D1628] text-white shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <Link2 className="w-5 h-5 text-sky-300 shrink-0" />
            <div className="min-w-0">
              <h2
                id="leave-sheet-apps-script-title"
                className="text-sm sm:text-base font-bold truncate"
              >
                Apps Script Dùng Chung (Báo cáo &amp; Lịch nghỉ)
              </h2>
              <p className="text-[11px] text-sky-200 truncate">
                Gộp chung Webhook Báo cáo &amp; Thống kê + sheet &ldquo;Lịch đăng ký nghỉ&rdquo;, không cần đăng nhập Google
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-9 h-9 flex items-center justify-center rounded-lg text-sky-100 hover:text-white hover:bg-white/15 cursor-pointer shrink-0"
            aria-label="Đóng cài đặt Apps Script"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <form
          onSubmit={handleSave}
          className="flex-1 overflow-y-auto custom-scrollbar p-4 sm:p-5 space-y-4"
        >
          {/* Target Spreadsheet Info + Quick 4-step Guide */}
          <div className="p-3.5 rounded-lg bg-[#F4F7FB] dark:bg-slate-800/70 border border-[#DFE7F0] dark:border-slate-700 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-bold text-[#263445] dark:text-white">
                File Google Sheet đích: Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm 2026
              </span>
              <a
                href={safeSheetUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#1976D2] dark:text-sky-400 hover:underline whitespace-nowrap shrink-0"
              >
                <span>Mở Google Sheet gốc</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
            <ol className="list-decimal pl-4 space-y-1 text-[11px] text-[#475569] dark:text-slate-300 leading-relaxed">
              <li>
                Mở file Google Sheet trên, chọn <strong>Tiện ích mở rộng &rarr; Apps Script</strong> (nếu đã cài sẵn script cho <em>Báo cáo &amp; Thống kê</em>, mở ngay dự án Apps Script đó).
              </li>
              <li>
                Thay thế toàn bộ bằng mã nguồn <strong>Apps Script tổng hợp</strong> bên dưới và nhấn <strong>Lưu</strong> (giữ nguyên toàn bộ API <code>get_sheets_and_values</code>, <code>ensure_sheets</code>, <code>batch_write</code>, <code>doGet</code>).
              </li>
              <li>
                Nếu triển khai lần đầu: chọn <strong>Triển khai &rarr; Triển khai mới &rarr; Ứng dụng web</strong> (Thực thi: <strong>Tôi</strong> &middot; Truy cập: <strong>Bất kỳ ai</strong>). Nếu nâng cấp script cũ: chọn <strong>Triển khai &rarr; Quản lý các triển khai &rarr; Chỉnh sửa &rarr; Phiên bản mới</strong> để giữ nguyên URL Web App đang dùng.
              </li>
              <li>
                Dán URL Web App (<code className="font-mono">https://script.google.com/macros/s/.../exec</code>) vào ô dưới đây để dùng chung cho cả 2 menu mà <strong>không cần đăng nhập Google</strong>.
              </li>
            </ol>
          </div>

          {errorMsg && (
            <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-200 text-xs font-medium">
              {errorMsg}
            </div>
          )}

          {/* APPS_SCRIPT_URL Input */}
          <div className="space-y-1.5">
            <label
              htmlFor="leave-sheet-apps-script-url-input"
              className="block text-xs font-bold text-[#263445] dark:text-slate-200"
            >
              Google Apps Script Web App URL (Lịch đăng ký nghỉ)
            </label>
            <input
              id="leave-sheet-apps-script-url-input"
              type="url"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              disabled={!config.canEditConfig}
              placeholder={
                config.canEditConfig
                  ? 'https://script.google.com/macros/s/.../exec'
                  : config.hasAppsScriptUrl
                    ? 'Đã được Quản trị viên cấu hình bảo mật trên máy chủ'
                    : 'Chưa cấu hình (liên hệ Quản trị viên / Lãnh đạo khoa)'
              }
              className="w-full min-h-[44px] px-3 py-2 text-xs sm:text-sm font-mono his-input disabled:opacity-70"
            />
            <div className="flex flex-wrap items-start justify-between gap-2 text-[11px] text-[#718096] dark:text-slate-400">
              <div className="flex items-start gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-[#1976D2] dark:text-sky-400 shrink-0 mt-0.5" />
                <span>
                  Chỉ chấp nhận đường dẫn HTTPS chính thức từ <code className="font-mono">script.google.com</code>.
                  Nếu để trống, hệ thống vẫn cho phép đồng bộ bằng nút Đăng nhập Google.
                </span>
              </div>
              {config.hasAppsScriptUrl && config.updatedByName && (
                <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-medium tabular-nums">
                  Cập nhật bởi {config.updatedByName}
                </span>
              )}
            </div>
          </div>

          {/* Collapsible Apps Script Source Code */}
          <div className="border border-[#DFE7F0] dark:border-slate-700 rounded-lg overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 bg-[#F4F7FB] dark:bg-slate-800/80 border-b border-[#DFE7F0] dark:border-slate-700">
              <button
                type="button"
                onClick={() => setShowScriptCode((v) => !v)}
                className="inline-flex items-center gap-2 text-xs font-bold text-[#263445] dark:text-slate-100 cursor-pointer"
              >
                <Code2 className="w-4 h-4 text-[#1976D2] dark:text-sky-400" />
                <span>Mã nguồn Apps Script tổng hợp (Báo cáo &amp; Thống kê + Lịch đăng ký nghỉ)</span>
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopyScript}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md his-btn-secondary text-[11px] cursor-pointer whitespace-nowrap shrink-0"
                >
                  {copiedCode ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                      <span>Đã sao chép</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>Sao chép mã</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setShowScriptCode((v) => !v)}
                  className="text-[11px] font-semibold text-[#1976D2] dark:text-sky-400 hover:underline cursor-pointer whitespace-nowrap shrink-0"
                >
                  {showScriptCode ? 'Thu gọn' : 'Xem mã'}
                </button>
              </div>
            </div>
            {showScriptCode && (
              <pre className="p-3 bg-slate-950 text-slate-100 text-[11px] font-mono overflow-x-auto max-h-60 custom-scrollbar leading-relaxed">
                {RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE}
              </pre>
            )}
            <div className="px-3.5 py-2 bg-amber-50/80 dark:bg-amber-950/30 border-t border-[#DFE7F0] dark:border-slate-700 text-[11px] text-amber-900 dark:text-amber-200">
              <strong>Lưu ý an toàn:</strong> Script dùng chung một URL cho cả <strong>Báo cáo &amp; Thống kê</strong> (<code className="font-mono">get_sheets_and_values</code>, <code className="font-mono">ensure_sheets</code>, <code className="font-mono">batch_write</code>) và đồng bộ <strong>&ldquo;Lịch đăng ký nghỉ&rdquo;</strong> (<code className="font-mono">sync_leave_schedule</code>); thao tác lịch nghỉ chỉ cập nhật riêng tab lịch nghỉ, không ảnh hưởng các tab báo cáo tháng.
            </div>
          </div>
        </form>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-4 sm:px-5 py-3.5 border-t border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-[#0D1628] shrink-0">
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            className="min-h-[40px] px-4 py-2 text-xs his-btn-secondary cursor-pointer whitespace-nowrap shrink-0"
          >
            Đóng
          </button>
          {config.canEditConfig && (
            <button
              type="button"
              onClick={handleSave}
              disabled={isSaving}
              className="inline-flex items-center gap-1.5 min-h-[40px] px-4 py-2 text-xs his-btn-primary cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60"
            >
              {isSaving ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Đang lưu...</span>
                </>
              ) : (
                <>
                  <Save className="w-4 h-4" />
                  <span>Lưu cấu hình Apps Script</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
