import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, FileSearch, GitCompare, Settings2, X } from 'lucide-react';
import { postgresSyncService } from '../../services/postgresSyncService';
import { DatabaseSyncWizardModal } from './DatabaseSyncWizardModal';

interface Props {
  isAdmin: boolean;
}

interface RecoveryStatus {
  recoveryBannerVisible?: boolean;
  primaryRecoveredAwaitingReview?: boolean;
  pendingSyncToPrimary?: boolean;
  recoveredDetectedAtMs?: number | null;
  lastFallbackWriteGroup?: string | null;
}

export const NeonRecoveryBanner: React.FC<Props> = ({ isAdmin }) => {
  const [status, setStatus] = useState<RecoveryStatus | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardInitialStep, setWizardInitialStep] = useState(1);

  const checkStatus = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const res = await fetch('/api/admin/db-sync/status', {
        headers: postgresSyncService.getAuthHeaders(),
        credentials: 'include',
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (data?.success) {
        setStatus(data as RecoveryStatus);
      }
    } catch {
      // silent
    }
  }, [isAdmin]);

  useEffect(() => {
    if (!isAdmin) return;
    void checkStatus();
    const id = setInterval(() => {
      void checkStatus();
    }, 60_000);
    return () => clearInterval(id);
  }, [isAdmin, checkStatus]);

  const handleDismiss = async () => {
    try {
      const res = await fetch('/api/admin/db-sync/dismiss-recovery', {
        method: 'POST',
        headers: postgresSyncService.getAuthHeaders(),
        credentials: 'include',
      });
      const data = await res.json().catch(() => null);
      if (data?.status) setStatus(data.status as RecoveryStatus);
      else setStatus((prev) => (prev ? { ...prev, recoveryBannerVisible: false } : null));
    } catch {
      setStatus((prev) => (prev ? { ...prev, recoveryBannerVisible: false } : null));
    }
  };

  if (!isAdmin || !status?.recoveryBannerVisible) {
    return wizardOpen ? (
      <DatabaseSyncWizardModal
        isOpen={wizardOpen}
        initialDirection="fallback_to_primary"
        initialStep={wizardInitialStep}
        onClose={() => setWizardOpen(false)}
        onStatusUpdated={() => void checkStatus()}
      />
    ) : null;
  }

  return (
    <>
      <div className="px-3 sm:px-4 md:px-5 py-2.5 border-b text-xs flex flex-wrap items-center justify-between gap-2.5 bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800/80 text-amber-900 dark:text-amber-100 print:hidden">
        <div className="flex items-start sm:items-center gap-2 min-w-0 flex-1">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 sm:mt-0 text-amber-600 dark:text-amber-400" />
          <div className="leading-relaxed">
            <strong>Neon đã hoạt động trở lại!</strong> Hệ thống phát hiện có dữ liệu phát sinh trên{' '}
            <strong>Supabase</strong> chưa được đồng bộ và <strong>chưa tự động ghi đè</strong> để bảo vệ dữ liệu. Vui lòng đối chiếu và xác nhận trước khi đồng bộ.
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              setWizardInitialStep(2);
              setWizardOpen(true);
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-semibold text-[11px] cursor-pointer"
          >
            <GitCompare className="w-3.5 h-3.5" />
            <span>Kiểm tra dữ liệu chênh lệch</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setWizardInitialStep(3);
              setWizardOpen(true);
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-slate-900 hover:bg-amber-100/70 text-amber-900 dark:text-amber-100 font-semibold text-[11px] cursor-pointer"
          >
            <FileSearch className="w-3.5 h-3.5" />
            <span>Xem báo cáo đối chiếu</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setWizardInitialStep(1);
              setWizardOpen(true);
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-emerald-300 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-[11px] cursor-pointer"
          >
            <Settings2 className="w-3.5 h-3.5" />
            <span>Bắt đầu thiết lập đồng bộ</span>
          </button>
          <button
            type="button"
            onClick={() => void handleDismiss()}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-amber-300/80 dark:border-amber-700 hover:bg-black/5 dark:hover:bg-white/10 font-semibold text-[11px] cursor-pointer"
            title="Ẩn tạm thông báo này"
          >
            <X className="w-3.5 h-3.5" />
            <span>Để sau</span>
          </button>
        </div>
      </div>

      <DatabaseSyncWizardModal
        isOpen={wizardOpen}
        initialDirection="fallback_to_primary"
        initialStep={wizardInitialStep}
        onClose={() => setWizardOpen(false)}
        onStatusUpdated={() => void checkStatus()}
      />
    </>
  );
};
