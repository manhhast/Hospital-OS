import React, { useState } from 'react';
import { ClipboardPaste, X } from 'lucide-react';

interface AttendancePasteModalProps {
  isOpen: boolean;
  targetEmployeeName: string;
  targetDateLabel: string;
  onClose: () => void;
  onSubmitPasteText: (rawText: string) => void;
}

export const AttendancePasteModal: React.FC<AttendancePasteModalProps> = ({
  isOpen,
  targetEmployeeName,
  targetDateLabel,
  onClose,
  onSubmitPasteText,
}) => {
  const [text, setText] = useState('');

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[92] flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs">
      <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-xl shadow-2xl max-w-2xl w-full overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#DFE7F0] dark:border-slate-700 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <ClipboardPaste className="w-5 h-5 text-[#1976D2] shrink-0" />
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-[#0F355B] dark:text-slate-100 truncate">
                Dán vùng dữ liệu từ Microsoft Excel
              </h3>
              <p className="text-xs text-[#718096] dark:text-slate-400 truncate">
                Ô bắt đầu dán: <strong>{targetEmployeeName}</strong> · <strong>{targetDateLabel}</strong>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-3">
          <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            Chọn vùng ô trong Excel, nhấn <kbd className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 font-mono text-[11px]">Ctrl + C</kbd>, sau đó nhấn vào ô bên dưới và dán (<kbd className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 font-mono text-[11px]">Ctrl + V</kbd>). Hệ thống tự động giữ nguyên vị trí cột/dòng và ô trống.
          </p>

          <textarea
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={8}
            placeholder={'Ví dụ:\nX\tX/2\t\tP\tLT\nO\tX\tX\tX\tCT'}
            className="w-full rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-slate-50 dark:bg-slate-900 p-3 font-mono text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#1976D2]"
          />
        </div>

        <div className="px-5 py-3 bg-slate-50 dark:bg-slate-900/60 border-t border-[#DFE7F0] dark:border-slate-700 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
          >
            Đóng
          </button>
          <button
            type="button"
            disabled={!text}
            onClick={() => {
              const payload = text;
              setText('');
              onSubmitPasteText(payload);
            }}
            className="px-4 py-2 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] disabled:opacity-45 text-white text-xs font-semibold cursor-pointer"
          >
            Kiểm tra &amp; Áp dụng
          </button>
        </div>
      </div>
    </div>
  );
};
