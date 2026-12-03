import React, { useState } from 'react';
import { Copy, X } from 'lucide-react';
import type { StaffProfile } from '../../types/hospital';

interface AttendanceCopyRangeModalProps {
  isOpen: boolean;
  daysInMonth: number;
  staffList: StaffProfile[];
  initialSourceUserId?: string;
  onClose: () => void;
  onConfirmCopy: (params: {
    sourceUserId: string;
    targetUserIds: string[];
    fromDay: number;
    toDay: number;
    targetStartDay: number;
    overwriteExisting: boolean;
  }) => void;
}

export const AttendanceCopyRangeModal: React.FC<AttendanceCopyRangeModalProps> = ({
  isOpen,
  daysInMonth,
  staffList,
  initialSourceUserId,
  onClose,
  onConfirmCopy,
}) => {
  const [sourceUserId, setSourceUserId] = useState(
    initialSourceUserId || staffList[0]?.userId || ''
  );
  const [targetUserIds, setTargetUserIds] = useState<string[]>([]);
  const [fromDay, setFromDay] = useState(1);
  const [toDay, setToDay] = useState(daysInMonth);
  const [targetStartDay, setTargetStartDay] = useState(1);
  const [overwriteExisting, setOverwriteExisting] = useState(true);

  if (!isOpen) return null;

  const toggleTarget = (uid: string) => {
    setTargetUserIds((prev) =>
      prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]
    );
  };

  return (
    <div className="fixed inset-0 z-[92] flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs">
      <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-xl shadow-2xl max-w-2xl w-full max-h-[90vh] flex flex-col overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#DFE7F0] dark:border-slate-700 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Copy className="w-5 h-5 text-[#1976D2]" />
            <div>
              <h3 className="text-sm font-bold text-[#0F355B] dark:text-slate-100">
                Sao chép chấm công giữa nhân viên / khoảng ngày
              </h3>
              <p className="text-xs text-[#718096] dark:text-slate-400">
                Sao chép nhanh ký hiệu chấm công từ nhân viên hoặc khoảng ngày nguồn sang đích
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

        <div className="p-5 space-y-4 overflow-y-auto custom-scrollbar">
          <div>
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
              Nhân viên nguồn
            </label>
            <select
              value={sourceUserId}
              onChange={(e) => setSourceUserId(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs"
            >
              {staffList.map((s) => (
                <option key={s.userId} value={s.userId}>
                  {s.fullName} ({s.room || s.departmentSection})
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Từ ngày nguồn
              </label>
              <input
                type="number"
                min={1}
                max={daysInMonth}
                value={fromDay}
                onChange={(e) => setFromDay(Math.max(1, Math.min(daysInMonth, Number(e.target.value) || 1)))}
                className="w-full px-3 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs tabular-nums"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Đến ngày nguồn
              </label>
              <input
                type="number"
                min={1}
                max={daysInMonth}
                value={toDay}
                onChange={(e) => setToDay(Math.max(1, Math.min(daysInMonth, Number(e.target.value) || daysInMonth)))}
                className="w-full px-3 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs tabular-nums"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Ngày bắt đầu đích
              </label>
              <input
                type="number"
                min={1}
                max={daysInMonth}
                value={targetStartDay}
                onChange={(e) => setTargetStartDay(Math.max(1, Math.min(daysInMonth, Number(e.target.value) || 1)))}
                className="w-full px-3 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs tabular-nums"
              />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                Chọn nhân viên đích ({targetUserIds.length} đã chọn)
              </label>
              <button
                type="button"
                onClick={() =>
                  setTargetUserIds(
                    targetUserIds.length === staffList.length
                      ? []
                      : staffList.map((s) => s.userId)
                  )
                }
                className="text-[11px] font-semibold text-[#1976D2] hover:underline cursor-pointer"
              >
                {targetUserIds.length === staffList.length ? 'Bỏ chọn tất cả' : 'Chọn tất cả'}
              </button>
            </div>
            <div className="max-h-48 overflow-y-auto border border-[#DFE7F0] dark:border-slate-700 rounded-lg divide-y divide-[#DFE7F0] dark:divide-slate-700">
              {staffList.map((s) => (
                <label
                  key={s.userId}
                  className="flex items-center gap-2.5 px-3 py-2 text-xs hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={targetUserIds.includes(s.userId)}
                    onChange={() => toggleTarget(s.userId)}
                    className="rounded border-slate-300 text-[#1976D2]"
                  />
                  <span className="font-medium text-slate-900 dark:text-slate-100">{s.fullName}</span>
                  <span className="text-slate-500 ml-auto">{s.room || s.departmentSection}</span>
                </label>
              ))}
            </div>
          </div>

          <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={overwriteExisting}
              onChange={(e) => setOverwriteExisting(e.target.checked)}
              className="rounded border-slate-300 text-[#1976D2]"
            />
            <span>Ghi đè các ô đã có ký hiệu tại nhân viên đích</span>
          </label>
        </div>

        <div className="px-5 py-3 bg-slate-50 dark:bg-slate-900/60 border-t border-[#DFE7F0] dark:border-slate-700 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold cursor-pointer"
          >
            Hủy
          </button>
          <button
            type="button"
            disabled={!sourceUserId || targetUserIds.length === 0}
            onClick={() => {
              onConfirmCopy({
                sourceUserId,
                targetUserIds,
                fromDay: Math.min(fromDay, toDay),
                toDay: Math.max(fromDay, toDay),
                targetStartDay,
                overwriteExisting,
              });
              onClose();
            }}
            className="px-4 py-2 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] disabled:opacity-45 text-white text-xs font-semibold cursor-pointer"
          >
            Thực hiện sao chép
          </button>
        </div>
      </div>
    </div>
  );
};
