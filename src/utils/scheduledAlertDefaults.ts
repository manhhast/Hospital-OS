import type { ScheduledAlertRuleConfig } from '../types/hospital';

export const DEFAULT_WARNING_THRESHOLDS = [7, 15, 30, 60];
export const DEFAULT_FORECAST_DAYS = [7, 30];
export const DEFAULT_TIMEZONE = 'Asia/Ho_Chi_Minh';

export const DEFAULT_SCHEDULED_ALERT_RULES: ScheduledAlertRuleConfig[] = [
  {
    id: 'morning_0700',
    name: 'Báo cáo Vận hành Đầu ngày (06:00)',
    description:
      'Tổng hợp công việc trong ngày & quá hạn, quân số nghỉ phép + dự báo 7/30 ngày, hồ sơ/chứng chỉ sắp hết hạn (7/15/30/60 ngày), bảo trì/kiểm định thiết bị và cảnh báo vận hành.',
    enabled: true,
    timeHHmm: '06:00',
    channel: 'telegram_and_inapp',
    frequency: 'daily',
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    timezone: DEFAULT_TIMEZONE,
    equipmentWarningDays: 60,
    contentFilters: {
      includeTasks: true,
      includeLeaves: true,
      includeLeaveForecast: true,
      includeDocuments: true,
      includeEquipment: true,
      includeOperationalAlerts: true,
      warningThresholdsDays: [7, 15, 30, 60],
      forecastDays: [7, 30]
    }
  },
  {
    id: 'noon_services_1245',
    name: 'Báo cáo Số liệu Dịch vụ Kỹ thuật Đợt 1 (11:30)',
    description:
      'Tổng hợp báo cáo số liệu dịch vụ kỹ thuật chi tiết theo từng nhóm & từng kỹ thuật (BHYT, Nhân dân, so sánh kỳ trước), công việc mở và danh sách nhân sự nghỉ — tương đương lệnh /tomtat.',
    enabled: true,
    timeHHmm: '11:30',
    channel: 'telegram_and_inapp',
    frequency: 'daily',
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    timezone: DEFAULT_TIMEZONE,
    contentFilters: {
      includeServices: true,
      includeTasks: true,
      includeLeaves: true
    }
  },
  {
    id: 'noon_services_1302',
    name: 'Báo cáo Số liệu Dịch vụ Kỹ thuật Đợt 2 (13:02)',
    description:
      'Cập nhật báo cáo số liệu dịch vụ kỹ thuật chi tiết theo từng nhóm & từng kỹ thuật (BHYT, Nhân dân, so sánh kỳ trước), công việc mở và danh sách nhân sự nghỉ lúc 13:02 — tương đương lệnh /tomtat.',
    enabled: true,
    timeHHmm: '13:02',
    channel: 'telegram_and_inapp',
    frequency: 'daily',
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    timezone: DEFAULT_TIMEZONE,
    contentFilters: {
      includeServices: true,
      includeTasks: true,
      includeLeaves: true
    }
  },
  {
    id: 'evening_1700',
    name: 'Báo cáo Chuẩn bị Ngày mai (17:00)',
    description:
      'Tổng kết công việc trong ngày và lập danh mục chuẩn bị cho ngày mai: lịch làm việc, quân số trực/nghỉ dự kiến theo khoa phòng, hồ sơ & thiết bị cần xử lý.',
    enabled: true,
    timeHHmm: '17:00',
    channel: 'telegram_and_inapp',
    frequency: 'daily',
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    timezone: DEFAULT_TIMEZONE,
    equipmentWarningDays: 60,
    contentFilters: {
      includeTasks: true,
      includeLeaves: true,
      includeDocuments: true,
      includeEquipment: true,
      includeOperationalAlerts: true,
      warningThresholdsDays: [7, 15, 30, 60]
    }
  }
];
