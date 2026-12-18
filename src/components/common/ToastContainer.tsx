import React from 'react';
import { CheckCircle2, AlertTriangle, XCircle, Info, X } from 'lucide-react';
import { ToastMessage } from '../../types/hospital';
import { sanitizeExternalUrl } from '../../utils/safeUrl';

interface ToastContainerProps {
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
}

export const ToastContainer: React.FC<ToastContainerProps> = ({ toasts, onDismiss }) => {
  if (toasts.length === 0) return null;

  return (
    <div className="fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] md:bottom-5 left-3 right-3 sm:left-auto sm:right-5 z-[70] flex flex-col space-y-2 sm:max-w-md sm:w-full pointer-events-none">
      {toasts.map((toast, idx) => {
        const isSuccess = toast.type === 'success';
        const isError = toast.type === 'error';
        const isWarning = toast.type === 'warning';
        const safeActionUrl = toast.actionUrl
          ? sanitizeExternalUrl(toast.actionUrl, { fallback: '' })
          : '';

        return (
          <div
            key={`${toast.id || 'toast'}-${idx}`}
            className={`pointer-events-auto flex items-start p-3.5 rounded-xl shadow-lg border border-[#DFE7F0] dark:border-slate-800 bg-white dark:bg-slate-900 transition-all duration-300 animate-in slide-in-from-bottom-5`}
          >
            <div className="shrink-0 mr-3 mt-0.5">
              {isSuccess && <CheckCircle2 className="w-5 h-5 text-emerald-600" />}
              {isError && <XCircle className="w-5 h-5 text-rose-600" />}
              {isWarning && <AlertTriangle className="w-5 h-5 text-amber-500" />}
              {!isSuccess && !isError && !isWarning && <Info className="w-5 h-5 text-[#1976D2]" />}
            </div>

            <div className="flex-1 min-w-0 pr-2">
              <h4 className="text-xs font-bold text-[#263445] dark:text-slate-100">{toast.title}</h4>
              <p className="text-xs text-[#718096] dark:text-slate-300 mt-0.5 leading-snug">{toast.message}</p>
              {safeActionUrl && (
                <a
                  href={safeActionUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-block mt-1.5 text-xs font-bold text-[#155A9C] dark:text-sky-400 underline hover:opacity-80"
                >
                  {toast.actionLabel || 'Mở liên kết ↗'}
                </a>
              )}
            </div>

            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              aria-label="Đóng thông báo"
              className="shrink-0 text-[#718096] hover:text-[#263445] dark:hover:text-slate-200 min-w-[36px] min-h-[36px] -mr-1.5 -mt-1.5 flex items-center justify-center rounded-lg cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        );
      })}
    </div>
  );
};
