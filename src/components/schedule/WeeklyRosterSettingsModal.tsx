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
import type { WeeklyRosterConfigState } from '../../types/weeklyRoster';
import {
  RECOMMENDED_GOOGLE_APPS_SCRIPT_CODE,
  WEEKLY_ROSTER_SPREADSHEET_URL,
} from '../../utils/weeklyRosterEngine';

interface WeeklyRosterSettingsModalProps {
  isOpen: boolean;
  config: WeeklyRosterConfigState;
  onClose: () => void;
  onSaveUrl: (url: string) => Promise<void>;
}

export const WeeklyRosterSettingsModal: React.FC<WeeklyRosterSettingsModalProps> = ({
  isOpen,
  config,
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
    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(RECOMMENDED_GOOGLE_APPS_SCRIPT_CODE);
        copied = true;
      }
    } catch {
      // Fall back to execCommand inside restricted iframes
    }
    if (!copied) {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = RECOMMENDED_GOOGLE_APPS_SCRIPT_CODE;
        textarea.setAttribute('readonly', 'true');
        textarea.style.position = 'fixed';
        textarea.style.top = '-9999px';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        copied = document.execCommand('copy');
        document.body.removeChild(textarea);
      } catch {
        copied = false;
      }
    }
    if (copied) {
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2200);
    } else {
      setShowScriptCode(true);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[85] flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="weekly-roster-settings-title"
    >
      <div className="w-full max-w-2xl max-h-[92dvh] flex flex-col bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-xl shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3.5 bg-[#0F355B] dark:bg-[#0D1628] text-white shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <Link2 className="w-5 h-5 text-sky-300 shrink-0" />
            <div className="min-w-0">
              <h2 id="weekly-roster-settings-title" className="text-sm sm:text-base font-bold truncate">
                Cài Đặt Kết Nối Google Sheet Hai Chiều
              </h2>
              <p className="text-[11px] text-sky-200 truncate">
                Đọc dữ liệu công khai (GViz) &amp; ghi trực tiếp qua Google Apps Script Web App
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-9 h-9 flex items-center justify-center rounded-lg text-sky-100 hover:text-white hover:bg-white/15 cursor-pointer shrink-0"
            aria-label="Đóng cài đặt"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content */}
        <form onSubmit={handleSave} className="flex-1 overflow-y-auto custom-scrollbar p-4 sm:p-5 space-y-4">
          {/* Source Google Sheet Info */}
          <div className="p-3.5 rounded-lg bg-[#F4F7FB] dark:bg-slate-800/70 border border-[#DFE7F0] dark:border-slate-700 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-bold text-[#263445] dark:text-white">
                Google Sheet Phòng Điều Dưỡng đang kết nối
              </span>
              <a
                href={WEEKLY_ROSTER_SPREADSHEET_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#1976D2] dark:text-sky-400 hover:underline whitespace-nowrap"
              >
                <span>Mở Google Sheet gốc</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
            <p className="text-[11px] text-[#718096] dark:text-slate-400">
              Đọc thời gian thực bằng Google Visualization API theo tên tab định dạng{' '}
              <code className="px-1 py-0.5 rounded bg-white dark:bg-slate-900 border border-[#DFE7F0] dark:border-slate-700 font-mono text-[11px]">
                Tháng MM.YYYY
              </code>{' '}
              (ví dụ: Tháng 12.2026).
            </p>
          </div>

          {errorMsg && (
            <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-200 text-xs font-medium">
              {errorMsg}
            </div>
          )}

          {/* APPS_SCRIPT_URL field */}
          <div className="space-y-1.5">
            <label
              htmlFor="apps-script-url-input"
              className="block text-xs font-bold text-[#263445] dark:text-slate-200"
            >
              Google Apps Script Web App URL (APPS_SCRIPT_URL)
            </label>
            <input
              id="apps-script-url-input"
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
            <div className="flex items-start gap-1.5 text-[11px] text-[#718096] dark:text-slate-400">
              <ShieldCheck className="w-3.5 h-3.5 text-[#1976D2] dark:text-sky-400 shrink-0 mt-0.5" />
              <span>
                Chỉ chấp nhận đường dẫn HTTPS chính thức từ{' '}
                <code className="font-mono">script.google.com</code>. Nếu để trống, đăng ký tuần vẫn
                được lưu tạm và hiển thị ngay trên hệ thống nội bộ.
              </span>
            </div>
          </div>

          {/* Collapsible Apps Script template */}
          <div className="border border-[#DFE7F0] dark:border-slate-700 rounded-lg overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 bg-[#F4F7FB] dark:bg-slate-800/80 border-b border-[#DFE7F0] dark:border-slate-700">
              <button
                type="button"
                onClick={() => setShowScriptCode((v) => !v)}
                className="inline-flex items-center gap-2 text-xs font-bold text-[#263445] dark:text-slate-100 cursor-pointer"
              >
                <Code2 className="w-4 h-4 text-[#1976D2] dark:text-sky-400" />
                <span>Mã nguồn Google Apps Script (doPost) chuẩn cho bảng tính</span>
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopyScript}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md his-btn-secondary text-[11px] cursor-pointer whitespace-nowrap"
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
                  className="text-[11px] font-semibold text-[#1976D2] dark:text-sky-400 hover:underline cursor-pointer whitespace-nowrap"
                >
                  {showScriptCode ? 'Thu gọn' : 'Xem mã'}
                </button>
              </div>
            </div>
            {showScriptCode && (
              <pre className="p-3 bg-slate-950 text-slate-100 text-[11px] font-mono overflow-x-auto max-h-60 custom-scrollbar leading-relaxed">
                {RECOMMENDED_GOOGLE_APPS_SCRIPT_CODE}
              </pre>
            )}
            <div className="px-3.5 py-2 bg-amber-50/80 dark:bg-amber-950/30 border-t border-[#DFE7F0] dark:border-slate-700 text-[11px] text-amber-900 dark:text-amber-200">
              <strong>Lưu ý triển khai:</strong> Mã Apps Script mới đã hỗ trợ đọc ngày ở hàng 9 kể cả khi định dạng kiểu Ngày (Date) hoặc công thức và tự dự phòng cột F–AJ. Sau khi dán mã mới vào Apps Script, hãy chọn <strong>Triển khai &rarr; Quản lý các triển khai &rarr; Chỉnh sửa &rarr; Phiên bản mới</strong> để áp dụng.
            </div>
          </div>
        </form>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-4 sm:px-5 py-3.5 border-t border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-[#0D1628] shrink-0">
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            className="min-h-[40px] px-4 py-2 text-xs his-btn-secondary cursor-pointer whitespace-nowrap"
          >
            Đóng
          </button>
          {config.canEditConfig && (
            <button
              type="button"
              onClick={handleSave}
              disabled={isSaving}
              className="inline-flex items-center gap-1.5 min-h-[40px] px-4 py-2 text-xs his-btn-primary cursor-pointer whitespace-nowrap disabled:opacity-60"
            >
              {isSaving ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Đang lưu...</span>
                </>
              ) : (
                <>
                  <Save className="w-4 h-4" />
                  <span>Lưu cấu hình kết nối</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
