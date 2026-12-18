import React from 'react';
import {
  BarChart3,
  Calendar,
  CheckSquare,
  LayoutDashboard,
  Menu,
} from 'lucide-react';

interface MobileBottomNavProps {
  activeModule: string;
  onSelectModule: (module: string) => void;
  onOpenMenu: () => void;
}

const PRIMARY_ITEMS = [
  { id: 'dashboard', label: 'Tổng quan', icon: LayoutDashboard },
  { id: 'schedule', label: 'Lịch trực', icon: Calendar },
  { id: 'tasks', label: 'Công việc', icon: CheckSquare },
  { id: 'reports', label: 'Báo cáo', icon: BarChart3 },
] as const;

export const MobileBottomNav: React.FC<MobileBottomNavProps> = ({
  activeModule,
  onSelectModule,
  onOpenMenu,
}) => {
  const isPrimaryActive = PRIMARY_ITEMS.some((item) => item.id === activeModule);

  return (
    <nav
      aria-label="Điều hướng nhanh trên di động"
      className="md:hidden fixed bottom-0 inset-x-0 z-40 bg-white/95 dark:bg-[#162033]/95 backdrop-blur-md border-t border-[#DFE7F0] dark:border-slate-700/80 pb-safe pl-safe pr-safe shadow-[0_-2px_10px_rgba(15,53,91,0.06)] print:hidden"
    >
      <div className="grid grid-cols-5 h-14">
        {PRIMARY_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeModule === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectModule(item.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`relative flex flex-col items-center justify-center gap-0.5 min-h-[44px] px-1 transition-all active:scale-95 cursor-pointer ${
                isActive
                  ? 'text-[#1976D2] dark:text-sky-400 font-bold'
                  : 'text-[#718096] dark:text-slate-400 hover:text-[#155A9C] dark:hover:text-slate-200 font-medium'
              }`}
            >
              {isActive && (
                <span
                  aria-hidden="true"
                  className="absolute top-0 left-1/2 -translate-x-1/2 w-7 h-0.5 rounded-full bg-[#1976D2] dark:bg-sky-400"
                />
              )}
              <Icon className={`w-5 h-5 shrink-0 ${isActive ? 'stroke-[2.4]' : 'stroke-[1.9]'}`} />
              <span className="text-[10px] leading-tight truncate max-w-full">
                {item.label}
              </span>
            </button>
          );
        })}

        <button
          type="button"
          onClick={onOpenMenu}
          className={`relative flex flex-col items-center justify-center gap-0.5 min-h-[44px] px-1 transition-all active:scale-95 cursor-pointer ${
            !isPrimaryActive
              ? 'text-[#1976D2] dark:text-sky-400 font-bold'
              : 'text-[#718096] dark:text-slate-400 hover:text-[#155A9C] dark:hover:text-slate-200 font-medium'
          }`}
          aria-label="Mở toàn bộ danh mục chức năng"
        >
          {!isPrimaryActive && (
            <span
              aria-hidden="true"
              className="absolute top-0 left-1/2 -translate-x-1/2 w-7 h-0.5 rounded-full bg-[#1976D2] dark:bg-sky-400"
            />
          )}
          <Menu className="w-5 h-5 shrink-0" />
          <span className="text-[10px] leading-tight">Danh mục</span>
        </button>
      </div>
    </nav>
  );
};
