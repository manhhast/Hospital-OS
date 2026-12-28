import type { AttendanceModuleId } from '../types/attendance';

export type ConfigModuleId =
  | 'settings'
  | 'telegram'
  | 'users'
  | 'notifications'
  | 'integration'
  | 'audit'
  | 'gas-architecture';

export const CONFIG_MODULE_IDS: ConfigModuleId[] = [
  'integration',
  'notifications',
  'users',
  'settings',
  'telegram',
  'audit',
  'gas-architecture',
];

export const ATTENDANCE_MODULE_IDS: AttendanceModuleId[] = [
  'attendance-overview',
  'attendance-monthly',
  'attendance-leave-balances',
  'attendance-leave-requests',
  'attendance-holidays',
  'attendance-reports',
  'attendance-symbols',
  'attendance-settings',
];
