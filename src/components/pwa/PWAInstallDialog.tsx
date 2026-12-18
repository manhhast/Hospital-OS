import React, { useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  PlusSquare,
  Share,
  Smartphone,
  Sparkles,
  X,
} from 'lucide-react';
import { usePWAInstall } from '../../hooks/usePWAInstall';
import { copyCurrentUrl } from '../../utils/pwaUtils';

interface PWAInstallDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onShowToast?: (title: string, message: string, type: 'success' | 'error' | 'warning' | 'info') => void;
}

export const PWAInstallDialog: React.FC<PWAInstallDialogProps> = ({
  isOpen,
  onClose,
  onShowToast,
}) => {
  const {
    isStandalone,
    isInstalled,
    isIOS,
    isIOSSafari,
    inAppBrowser,
    canPromptNative,
    isInstalling,
    promptNativeInstall,
  } = usePWAInstall();
  const [copiedUrl, setCopiedUrl] = useState(false);

  if (!isOpen) return null;

  const handleCopyUrl = async () => {
    const ok = await copyCurrentUrl();
    if (ok) {
      setCopiedUrl(true);
      onShowToast?.(
        'Đã sao chép liên kết',
        `Hãy dán liên kết vào trình duyệt ${isIOS ? 'Safari' : 'Google Chrome'} để cài đặt ứng dụng.`,
        'success'
      );
      window.setTimeout(() => setCopiedUrl(false), 2500);
    } else {
      onShowToast?.(
        'Không thể tự động sao chép',
        'Vui lòng chọn menu mở trình duyệt ngoài trong ứng dụng.',
        'warning'
      );
    }
  };

  const handleInstallNow = async () => {
    const outcome = await promptNativeInstall();
    if (outcome === 'accepted') {
      onShowToast?.(
        'Đã cài đặt ứng dụng',
        'CLS WorkHub đã được thêm vào màn hình chính thiết bị của bạn.',
        'success'
      );
      onClose();
    } else if (outcome === 'dismissed') {
      onShowToast?.(
        'Đã tạm hoãn cài đặt',
        'Bạn có thể cài đặt lại bất kỳ lúc nào từ menu Cài đặt hoặc Hồ sơ cá nhân.',
        'info'
      );
    }
  };

  return (
    <div
      className="fixed inset-0 z-[80] flex items-end sm:items-center justify-center p-0 sm:p-4 bg-slate-950/60 backdrop-blur-xs animate-in fade-in duration-150"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pwa-install-title"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-md bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-2xl border border-[#DFE7F0] dark:border-slate-700/80 shadow-2xl max-h-[90dvh] overflow-y-auto pb-safe"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-[#DFE7F0] dark:border-slate-800 flex items-center justify-between gap-3 bg-[#F4F7FB] dark:bg-slate-800/70">
          <div className="flex items-center gap-3 min-w-0">
            <img
              src="/pwa-192x192.png"
              alt="CLS WorkHub"
              className="w-11 h-11 rounded-xl border border-[#1976D2]/25 shadow-xs shrink-0"
            />
            <div className="min-w-0">
              <h2
                id="pwa-install-title"
                className="text-sm sm:text-base font-bold text-[#263445] dark:text-slate-100 truncate"
              >
                Cài đặt CLS WorkHub lên thiết bị
              </h2>
              <p className="text-xs text-[#718096] dark:text-slate-400 truncate">
                Khoa Cận Lâm Sàng · BVĐK Sông Thương
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-[#718096] hover:text-[#263445] dark:hover:text-slate-200 hover:bg-white/80 dark:hover:bg-slate-700 transition-colors cursor-pointer shrink-0"
            aria-label="Đóng hộp thoại cài đặt"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 text-xs sm:text-[13px] text-[#263445] dark:text-slate-200">
          {isStandalone || isInstalled ? (
            <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 flex items-start gap-3">
              <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-bold text-emerald-900 dark:text-emerald-200">
                  Ứng dụng đã được cài đặt
                </p>
                <p className="text-xs text-emerald-800/90 dark:text-emerald-300/90 leading-relaxed">
                  Bạn có thể mở CLS WorkHub trực tiếp từ biểu tượng trên màn hình chính với giao diện toàn màn hình như ứng dụng gốc.
                </p>
              </div>
            </div>
          ) : (
            <>
              <div className="p-3.5 rounded-xl bg-[#EAF4FF]/70 dark:bg-sky-950/35 border border-[#1976D2]/20 dark:border-sky-900/50 space-y-2">
                <div className="font-bold text-[#155A9C] dark:text-sky-300 flex items-center gap-1.5">
                  <Sparkles className="w-4 h-4 text-[#1976D2] shrink-0" />
                  <span>Lợi ích khi cài đặt ứng dụng (PWA)</span>
                </div>
                <ul className="space-y-1 text-xs text-[#263445] dark:text-slate-300 list-disc pl-4">
                  <li>Mở nhanh 1 chạm từ Màn hình chính điện thoại hoặc máy tính.</li>
                  <li>Hiển thị toàn màn hình gọn gàng, không vướng thanh địa chỉ trình duyệt.</li>
                  <li>Tự động cập nhật phiên bản mới và bảo mật tuyệt đối dữ liệu bệnh viện.</li>
                </ul>
              </div>

              {inAppBrowser && (
                <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 text-amber-900 dark:text-amber-200 space-y-2.5">
                  <p className="font-bold flex items-center gap-1.5">
                    <ExternalLink className="w-4 h-4 shrink-0" />
                    <span>Bạn đang mở bằng trình duyệt trong {inAppBrowser}</span>
                  </p>
                  <p className="text-xs leading-relaxed">
                    Trình duyệt nhúng của {inAppBrowser} chưa hỗ trợ cài đặt ứng dụng. Vui lòng chọn menu mở liên kết bằng{' '}
                    <strong>{isIOS ? 'Safari' : 'Google Chrome'}</strong> hoặc sao chép liên kết bên dưới.
                  </p>
                  <button
                    type="button"
                    onClick={() => void handleCopyUrl()}
                    className="min-h-[40px] w-full px-3 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                  >
                    {copiedUrl ? <Check className="w-3.5 h-3.5 shrink-0" /> : <Copy className="w-3.5 h-3.5 shrink-0" />}
                    <span>{copiedUrl ? 'Đã sao chép liên kết ứng dụng!' : `Sao chép liên kết mở bằng ${isIOS ? 'Safari' : 'Chrome'}`}</span>
                  </button>
                </div>
              )}

              {canPromptNative ? (
                <div className="space-y-3">
                  <button
                    type="button"
                    onClick={() => void handleInstallNow()}
                    disabled={isInstalling}
                    className="w-full min-h-[46px] px-4 py-2.5 bg-[#1976D2] hover:bg-[#155A9C] text-white rounded-xl font-bold text-sm flex items-center justify-center gap-2 shadow-sm transition-colors cursor-pointer disabled:opacity-60"
                  >
                    <Download className="w-4 h-4 shrink-0" />
                    <span>{isInstalling ? 'Đang cài đặt...' : 'Cài đặt ngay lên màn hình chính'}</span>
                  </button>
                  <p className="text-[11px] text-center text-[#718096] dark:text-slate-400">
                    Biểu tượng <strong>CLS WorkHub</strong> sẽ xuất hiện ngay trên thiết bị của bạn.
                  </p>
                </div>
              ) : isIOS ? (
                <div className="space-y-2.5">
                  <p className="font-bold text-[#263445] dark:text-slate-100 flex items-center gap-1.5">
                    <Smartphone className="w-4 h-4 text-[#1976D2]" />
                    <span>Hướng dẫn cài đặt trên iPhone / iPad ({isIOSSafari ? 'Safari' : 'Mở bằng Safari'})</span>
                  </p>
                  <ol className="space-y-2 text-xs">
                    <li className="flex items-start gap-2.5 p-2.5 rounded-lg bg-[#F4F7FB] dark:bg-slate-800/80 border border-[#DFE7F0] dark:border-slate-700">
                      <span className="w-5 h-5 rounded-full bg-[#1976D2] text-white font-bold flex items-center justify-center shrink-0 text-[11px]">
                        1
                      </span>
                      <div className="min-w-0 leading-relaxed">
                        Tại trình duyệt <strong>Safari</strong>, nhấn vào biểu tượng{' '}
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 border border-[#DFE7F0] dark:border-slate-600 font-semibold text-[#1976D2]">
                          <Share className="w-3 h-3" /> Chia sẻ
                        </span>{' '}
                        ở thanh công cụ bên dưới màn hình.
                      </div>
                    </li>
                    <li className="flex items-start gap-2.5 p-2.5 rounded-lg bg-[#F4F7FB] dark:bg-slate-800/80 border border-[#DFE7F0] dark:border-slate-700">
                      <span className="w-5 h-5 rounded-full bg-[#1976D2] text-white font-bold flex items-center justify-center shrink-0 text-[11px]">
                        2
                      </span>
                      <div className="min-w-0 leading-relaxed">
                        Cuộn xuống và chọn mục{' '}
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 border border-[#DFE7F0] dark:border-slate-600 font-semibold">
                          <PlusSquare className="w-3 h-3 text-[#1976D2]" /> Thêm vào màn hình chính
                        </span>{' '}
                        (Add to Home Screen).
                      </div>
                    </li>
                    <li className="flex items-start gap-2.5 p-2.5 rounded-lg bg-[#F4F7FB] dark:bg-slate-800/80 border border-[#DFE7F0] dark:border-slate-700">
                      <span className="w-5 h-5 rounded-full bg-[#1976D2] text-white font-bold flex items-center justify-center shrink-0 text-[11px]">
                        3
                      </span>
                      <div className="min-w-0 leading-relaxed">
                        Nhấn <strong>Thêm (Add)</strong> ở góc trên bên phải để hoàn tất cài đặt.
                      </div>
                    </li>
                  </ol>
                </div>
              ) : (
                <div className="space-y-2.5">
                  <p className="font-bold text-[#263445] dark:text-slate-100">
                    Cách cài đặt từ trình duyệt của bạn:
                  </p>
                  <div className="p-3 rounded-lg bg-[#F4F7FB] dark:bg-slate-800/80 border border-[#DFE7F0] dark:border-slate-700 text-xs space-y-1.5 leading-relaxed">
                    <p>
                      • Trên <strong>Android (Chrome)</strong>: Nhấn biểu tượng menu <strong>⋮</strong> ở góc trên bên phải &rarr; chọn <strong>&ldquo;Cài đặt ứng dụng&rdquo;</strong> hoặc <strong>&ldquo;Thêm vào màn hình chính&rdquo;</strong>.
                    </p>
                    <p>
                      • Trên <strong>Máy tính (Chrome / Edge)</strong>: Nhấn biểu tượng <strong>Cài đặt</strong> ở cuối thanh địa chỉ URL, hoặc mở menu trình duyệt &rarr; <strong>Cài đặt CLS WorkHub</strong>.
                    </p>
                  </div>
                </div>
              )}
            </>
          )}

          <div className="pt-2 flex justify-end">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] px-4 py-2 rounded-xl border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 hover:bg-[#EAF4FF] dark:hover:bg-slate-700 font-semibold text-xs text-[#263445] dark:text-slate-200 transition-colors cursor-pointer"
            >
              Đóng
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
