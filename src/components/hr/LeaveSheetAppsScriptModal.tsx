import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Link2,
  Loader2,
  Save,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  googleLeaveSheetService,
  type LeaveSheetAppsScriptConfigState,
} from '../../services/googleLeaveSheetService';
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

interface PingState {
  status: 'success' | 'warning' | 'error';
  message: string;
  detail?: string;
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback (common inside sandboxed iframes)
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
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
  const [isTesting, setIsTesting] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pingResult, setPingResult] = useState<PingState | null>(null);
  const [copiedCode, setCopiedCode] = useState<boolean>(false);
  const [copyWarning, setCopyWarning] = useState<string | null>(null);
  const [showScriptCode, setShowScriptCode] = useState<boolean>(false);
  const codeBlockRef = useRef<HTMLPreElement | null>(null);

  const scriptLineCount = useMemo(
    () => RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE.split('\n').length,
    []
  );

  const urlFormatHint = useMemo(() => {
    const trimmed = urlInput.trim();
    if (!trimmed) return null;
    if (trimmed.includes('docs.google.com/spreadsheets')) {
      return 'Đây là link file Google Sheet, chưa phải link Web App Apps Script (cần dạng https://script.google.com/macros/s/.../exec).';
    }
    if (/^https:\/\/script\.google\.com\/.*\/dev\/?$/i.test(trimmed)) {
      return 'Đây là link chạy thử (/dev). Vui lòng bấm Triển khai (Deploy) và sao chép link chính thức kết thúc bằng /exec.';
    }
    return null;
  }, [urlInput]);

  useEffect(() => {
    if (isOpen) {
      setUrlInput(config.appsScriptUrl || '');
      setErrorMsg(null);
      setPingResult(null);
      setCopiedCode(false);
      setCopyWarning(null);
    }
  }, [isOpen, config.appsScriptUrl]);

  if (!isOpen) return null;

  const safeSheetUrl = sanitizeExternalUrl(
    targetSpreadsheetUrl || DEFAULT_SHARED_REPORT_SPREADSHEET_URL,
    { fallback: DEFAULT_SHARED_REPORT_SPREADSHEET_URL }
  );

  const handleSave = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setErrorMsg(null);
    setIsSaving(true);
    try {
      await onSaveUrl(urlInput.trim());
      onClose();
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Không thể lưu URL Google Apps Script.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleTestConnection = async () => {
    const trimmed = urlInput.trim();
    setErrorMsg(null);
    setPingResult(null);
    if (!trimmed) {
      setPingResult({
        status: 'error',
        message: 'Vui lòng dán Google Apps Script Web App URL trước khi kiểm tra.',
      });
      return;
    }
    if (urlFormatHint) {
      setPingResult({ status: 'error', message: urlFormatHint });
      return;
    }

    setIsTesting(true);
    try {
      const res = await googleLeaveSheetService.testAppsScriptUrl(trimmed);
      if (res.isUnifiedLatest) {
        setPingResult({
          status: 'success',
          message: `Kết nối thành công · Phiên bản ${res.version || 'mới nhất'} · Phản hồi ${res.latencyMs}ms`,
          detail: res.workbookTitle
            ? `File đích: ${res.workbookTitle} · Hỗ trợ đầy đủ Báo cáo & Lịch nghỉ`
            : 'Hỗ trợ đầy đủ Báo cáo & Thống kê + Lịch đăng ký nghỉ.',
        });
      } else {
        setPingResult({
          status: 'warning',
          message: `Đã kết nối (${res.latencyMs}ms) nhưng đang chạy mã Apps Script cũ`,
          detail:
            res.note ||
            'Hãy sao chép mã Apps Script mới bên dưới, dán vào trình soạn thảo và chọn Triển khai -> Quản lý các triển khai -> Chỉnh sửa -> Phiên bản mới.',
        });
      }
    } catch (err) {
      setPingResult({
        status: 'error',
        message: (err as Error)?.message || 'Không thể kết nối tới Google Apps Script.',
      });
    } finally {
      setIsTesting(false);
    }
  };

  const handleCopyScript = async () => {
    setCopyWarning(null);
    const ok = await copyTextWithFallback(RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE);
    if (ok) {
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2400);
      return;
    }

    setShowScriptCode(true);
    setCopyWarning('Trình duyệt chặn tự động sao chép. Đã mở và bôi đen toàn bộ mã — vui lòng nhấn Ctrl+C (hoặc Cmd+C).');
    window.setTimeout(() => {
      if (codeBlockRef.current) {
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(codeBlockRef.current);
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
    }, 30);
  };

  const handleDownloadGsFile = () => {
    const blob = new Blob([RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE], {
      type: 'text/plain;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'CLS-WorkHub-Unified-AppsScript.gs';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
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
                Nhấn <strong>Sao chép mã</strong> (hoặc <strong>Tải file .gs</strong>) bên dưới, xóa hết mã cũ trong trình soạn thảo Apps Script, dán mã mới vào và nhấn <strong>Lưu</strong> (<code className="font-mono">Ctrl+S</code>).
              </li>
              <li>
                <strong>Triển khai lần đầu:</strong> Chọn <strong>Triển khai &rarr; Triển khai mới &rarr; Ứng dụng web</strong> (Thực thi: <strong>Tôi</strong> &middot; Truy cập: <strong>Bất kỳ ai</strong>). <strong>Nếu nâng cấp script cũ:</strong> Chọn <strong>Triển khai &rarr; Quản lý các triển khai &rarr; Chỉnh sửa &rarr; Phiên bản mới</strong> để giữ nguyên URL Web App đang dùng.
              </li>
              <li>
                Dán URL Web App (<code className="font-mono">https://script.google.com/macros/s/.../exec</code>) vào ô bên dưới, bấm <strong>Kiểm tra kết nối</strong> rồi nhấn <strong>Lưu cấu hình Apps Script</strong>.
              </li>
            </ol>
          </div>

          {errorMsg && (
            <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-200 text-xs font-medium">
              {errorMsg}
            </div>
          )}

          {/* APPS_SCRIPT_URL Input + Test Connection */}
          <div className="space-y-1.5">
            <label
              htmlFor="leave-sheet-apps-script-url-input"
              className="block text-xs font-bold text-[#263445] dark:text-slate-200"
            >
              Google Apps Script Web App URL (Lịch đăng ký nghỉ)
            </label>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                id="leave-sheet-apps-script-url-input"
                type="url"
                value={urlInput}
                onChange={(e) => {
                  setUrlInput(e.target.value);
                  setPingResult(null);
                  setErrorMsg(null);
                }}
                disabled={!config.canEditConfig}
                placeholder={
                  config.canEditConfig
                    ? 'https://script.google.com/macros/s/.../exec'
                    : config.hasAppsScriptUrl
                      ? 'Đã được Quản trị viên cấu hình bảo mật trên máy chủ'
                      : 'Chưa cấu hình (liên hệ Quản trị viên / Lãnh đạo khoa)'
                }
                className="flex-1 min-w-0 min-h-[42px] px-3 py-2 text-xs sm:text-sm font-mono his-input disabled:opacity-70"
              />
              {config.canEditConfig && (
                <button
                  type="button"
                  onClick={() => void handleTestConnection()}
                  disabled={isTesting || !urlInput.trim()}
                  className="inline-flex items-center justify-center gap-1.5 min-h-[42px] px-3.5 py-2 text-xs font-semibold his-btn-secondary cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  {isTesting ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Đang kiểm tra...</span>
                    </>
                  ) : (
                    <>
                      <Activity className="w-3.5 h-3.5 text-[#1976D2] dark:text-sky-400" />
                      <span>Kiểm tra kết nối</span>
                    </>
                  )}
                </button>
              )}
            </div>

            {urlFormatHint && (
              <div className="flex items-start gap-1.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{urlFormatHint}</span>
              </div>
            )}

            {pingResult && (
              <div
                className={`p-2.5 rounded-lg border text-[11px] space-y-0.5 ${
                  pingResult.status === 'success'
                    ? 'bg-emerald-50 dark:bg-emerald-950/35 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                    : pingResult.status === 'warning'
                      ? 'bg-amber-50 dark:bg-amber-950/35 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200'
                      : 'bg-rose-50 dark:bg-rose-950/35 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-200'
                }`}
              >
                <div className="flex items-center gap-1.5 font-bold tabular-nums">
                  {pingResult.status === 'success' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span>{pingResult.message}</span>
                </div>
                {pingResult.detail && <p className="pl-5 opacity-90">{pingResult.detail}</p>}
              </div>
            )}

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
                className="inline-flex items-center gap-2 text-xs font-bold text-[#263445] dark:text-slate-100 cursor-pointer text-left"
              >
                <Code2 className="w-4 h-4 text-[#1976D2] dark:text-sky-400 shrink-0" />
                <span>Mã nguồn Apps Script tổng hợp</span>
                <span className="text-[11px] font-normal text-[#718096] dark:text-slate-400 tabular-nums">
                  · Phiên bản 2026.12.2 · {scriptLineCount} dòng
                </span>
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleCopyScript()}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md his-btn-secondary text-[11px] font-semibold cursor-pointer whitespace-nowrap shrink-0"
                >
                  {copiedCode ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                      <span className="text-emerald-700 dark:text-emerald-400">Đã sao chép</span>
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
                  onClick={handleDownloadGsFile}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md his-btn-secondary text-[11px] font-semibold cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Tải file .gs</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowScriptCode((v) => !v)}
                  className="text-[11px] font-semibold text-[#1976D2] dark:text-sky-400 hover:underline cursor-pointer whitespace-nowrap shrink-0 px-1"
                >
                  {showScriptCode ? 'Thu gọn' : 'Xem mã'}
                </button>
              </div>
            </div>
            {copyWarning && (
              <div className="px-3.5 py-2 bg-amber-50 dark:bg-amber-950/40 border-b border-[#DFE7F0] dark:border-slate-700 text-[11px] text-amber-900 dark:text-amber-200">
                {copyWarning}
              </div>
            )}
            {showScriptCode && (
              <pre
                ref={codeBlockRef}
                className="p-3.5 bg-slate-950 text-slate-100 text-[11px] font-mono overflow-auto max-h-72 custom-scrollbar leading-relaxed select-all"
              >
                {RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE}
              </pre>
            )}
            <div className="px-3.5 py-2 bg-amber-50/80 dark:bg-amber-950/30 border-t border-[#DFE7F0] dark:border-slate-700 text-[11px] text-amber-900 dark:text-amber-200 leading-relaxed">
              <strong>Lưu ý an toàn &amp; hiệu năng:</strong> Script dùng chung một URL cho cả <strong>Báo cáo &amp; Thống kê</strong> (<code className="font-mono">ping</code>, <code className="font-mono">get_sheets_and_values</code>, <code className="font-mono">ensure_sheets</code>, <code className="font-mono">batch_write</code>) và đồng bộ <strong>&ldquo;Lịch đăng ký nghỉ&rdquo;</strong> (<code className="font-mono">sync_leave_schedule</code>). Bản 2026.12.2 đã bổ sung khóa đồng thời (<code className="font-mono">ScriptLock</code>), chống lỗi tách ngày nửa buổi (<code className="font-mono">1/2</code>) và ghi màu hàng loạt nhanh gấp 10 lần.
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
              onClick={() => void handleSave()}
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
