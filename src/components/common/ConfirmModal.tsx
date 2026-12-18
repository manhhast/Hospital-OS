import React from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';

interface ConfirmModalProps {
  isOpen: boolean;
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  isDanger?: boolean;
  isLoading?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  isOpen,
  title,
  message,
  confirmText = 'Xác nhận',
  cancelText = 'Hủy bỏ',
  isDanger = false,
  isLoading = false,
  onConfirm,
  onCancel
}) => {
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[85] flex items-end sm:items-center justify-center p-2.5 sm:p-4 bg-slate-950/55 backdrop-blur-xs animate-in fade-in duration-200 pb-safe">
      <div className="bg-white dark:bg-slate-900 rounded-2xl sm:rounded-xl shadow-2xl border border-[#DFE7F0] dark:border-slate-800 max-w-md w-full max-h-[90dvh] overflow-y-auto p-4 sm:p-5 space-y-4">
        <div className="flex items-start space-x-3">
          <div className={`p-2.5 rounded-lg shrink-0 ${isDanger ? 'bg-rose-50 text-rose-600 border border-rose-200 dark:bg-rose-900/30 dark:border-rose-800' : 'bg-amber-50 text-amber-600 border border-amber-200 dark:bg-amber-900/30 dark:border-amber-800'}`}>
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h3 className="text-base font-bold text-[#263445] dark:text-slate-100">{title}</h3>
            <p className="text-xs sm:text-[13px] text-[#718096] dark:text-slate-300 mt-1 leading-relaxed">{message}</p>
          </div>
        </div>

        <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2 sm:gap-2.5 pt-3 border-t border-[#DFE7F0] dark:border-slate-800">
          <button
            type="button"
            disabled={isLoading}
            onClick={onCancel}
            className="min-h-[44px] sm:min-h-[38px] px-4 py-2 text-xs font-semibold text-[#263445] dark:text-slate-300 bg-[#F4F7FB] dark:bg-slate-800 hover:bg-[#EAF4FF] dark:hover:bg-slate-700 border border-[#DFE7F0] dark:border-slate-700 rounded-xl sm:rounded-lg transition-colors cursor-pointer"
          >
            {cancelText}
          </button>
          <button
            type="button"
            disabled={isLoading}
            onClick={onConfirm}
            className={`min-h-[44px] sm:min-h-[38px] flex items-center justify-center space-x-2 px-4 py-2 text-xs font-semibold text-white rounded-xl sm:rounded-lg transition-colors cursor-pointer ${
              isDanger
                ? 'bg-rose-600 hover:bg-rose-700 disabled:bg-rose-400'
                : 'bg-[#1976D2] hover:bg-[#155A9C] disabled:opacity-60'
            }`}
          >
            {isLoading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>{confirmText}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
