/**
 * Lightweight, zero-dependency signal bridge allowing domain stores
 * (attendance, weekly roster, leave sheet, AI memory) to record writes
 * performed while on the Supabase fallback database without circular imports.
 */

export type FallbackWriteGroupKey =
  | "staff"
  | "organization"
  | "users_rbac"
  | "attendance"
  | "weekly_roster"
  | "leave_legacy"
  | "reports"
  | "operations"
  | "settings_config"
  | "meta_telegram"
  | "ai_and_logs"
  | "general";

type FallbackWriteHandler = (groupKey: FallbackWriteGroupKey, detail?: string) => void;

let activeHandler: FallbackWriteHandler | null = null;

export function registerFallbackWriteHandler(handler: FallbackWriteHandler | null): void {
  activeHandler = handler;
}

export function markFallbackWrite(groupKey: FallbackWriteGroupKey, detail?: string): void {
  if (!activeHandler) return;
  try {
    activeHandler(groupKey, detail);
  } catch {
    // Non-fatal: never break business writes because of sync signal bookkeeping
  }
}
