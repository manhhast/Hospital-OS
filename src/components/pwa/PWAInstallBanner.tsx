import React from 'react';
import { Download, ExternalLink, Smartphone, X } from 'lucide-react';
import { usePWAInstall } from '../../hooks/usePWAInstall';

interface PWAInstallBannerProps {
  onOpenInstallDialog: () => void;
  onShowToast?: (
    title: string,
    message: string,
    type?: 'success' | 'error' | 'warning' | 'info'
  ) => void;
}

export const PWAInstallBanner: React.FC<PWAInstallBannerProps> = ({
  onOpenInstallDialog,
  onShowToast,
}) => {
  const {
    isStandalone,
    isInstalled,
    isIOS,
    inAppBrowser,
    canPromptNative,
    isDismissed,
    isInstalling,
    promptNativeInstall,
    dismissTip,
  } = usePWAInstall();

  if (isStandalone || isInstalled || isDismissed) {
    return null;
  }

  const handlePrimaryAction = async () => {
    if (canPromptNative && !inAppBrowser) {
      const outcome = await promptNativeInstall();
      if (outcome === 'accepted') {
        onShowToast?.(
          'Đã cài đặt ứng dụng',
          'CLS WorkHub đã được thêm vào màn hình chính thiết bị.',
          'success'
        );
        return;
      }
      if (outcome === 'dismissed') {
        return;
      }
    }
    onOpenInstallDialog();
  };

  return (
    <div className="lg:hidden mb-3 rounded-xl border border-[#1976D2]/25 dark:border-sky-800/70 bg-gradient-to-r from-[#EAF4FF] via-white to-[#F4F7FB] dark:from-sky-950/50 dark:via-slate-900 dark:to-slate-900 p-3 shadow-2xs print:hidden">
      <div className="flex items-start justify-between gap-2.5">
        <div className="flex items-start gap-2.5 min-w-0 flex-1">
          <img
            src="/pwa-192x192.png"
            alt="CLS WorkHub"
            className="w-10 h-10 rounded-xl border border-[#1976D2]/20 shadow-2xs shrink-0 mt-0.5"
          />
          <div className="min-w-0 flex-1">
            <h3 className="text-xs sm:text-[13px] font-bold text-[#0F355B] dark:text-sky-200 leading-snug">
              {inAppBrowser
                ? `Đang mở trong ${inAppBrowser} — Chưa cài được App`
                : 'Cài đặt CLS WorkHub lên màn hình chính'}
            </h3>
            <p className="text-[11px] text-[#475569] dark:text-slate-300 mt-0.5 leading-relaxed">
              {inAppBrowser
                ? `Hãy mở bằng ${isIOS ? 'Safari' : 'Chrome'} để thêm ứng dụng ra màn hình chính.`
                : canPromptNative
                  ? 'Cài đặt nhanh 1 chạm để mở toàn màn hình như ứng dụng điện thoại.'
                  : isIOS
                    ? 'Thêm ra màn hình chính qua Safari (Chia sẻ → Thêm vào MH chính).'
                    : 'Thêm ra màn hình chính để truy cập nhanh lịch trực, công việc và báo cáo.'}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={dismissTip}
          className="min-w-[36px] min-h-[36px] -mr-1 -mt-1 flex items-center justify-center rounded-lg text-[#718096] hover:text-[#263445] dark:text-slate-400 dark:hover:text-slate-200 hover:bg-black/5 dark:hover:bg-white/10 transition-colors cursor-pointer shrink-0"
          aria-label="Ẩn gợi ý cài đặt ứng dụng"
          title="Để sau"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="mt-2.5 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={dismissTip}
          className="min-h-[40px] px-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-[11px] font-semibold text-[#475569] dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
        >
          Để sau
        </button>
        <button
          type="button"
          disabled={isInstalling}
          onClick={() => void handlePrimaryAction()}
          className="min-h-[40px] px-3.5 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-[11px] font-bold inline-flex items-center gap-1.5 shadow-2xs transition-colors cursor-pointer disabled:opacity-60"
        >
          {inAppBrowser ? (
            <ExternalLink className="w-3.5 h-3.5 shrink-0" />
          ) : canPromptNative ? (
            <Download className="w-3.5 h-3.5 shrink-0" />
          ) : (
            <Smartphone className="w-3.5 h-3.5 shrink-0" />
          )}
          <span>
            {isInstalling
              ? 'Đang cài đặt...'
              : inAppBrowser
                ? 'Xem cách mở'
                : canPromptNative
                  ? 'Cài đặt ngay'
                  : 'Hướng dẫn cài đặt'}
          </span>
        </button>
      </div>
    </div>
  );
};
