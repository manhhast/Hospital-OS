export type FontScaleMode = 'small' | 'normal' | 'large' | 'xlarge';

export interface FontScalePreset {
  id: FontScaleMode;
  label: string;
  shortLabel: string;
  percentLabel: string;
  description: string;
  previewPxLabel: string;
  rootClass: string;
}

export const DEFAULT_FONT_SCALE: FontScaleMode = 'normal';
export const FONT_SCALE_STORAGE_KEY = 'font_scale';

export const FONT_SCALE_PRESETS: FontScalePreset[] = [
  {
    id: 'small',
    label: 'Thu gọn (Nhỏ)',
    shortLabel: 'Nhỏ',
    percentLabel: '90%',
    description: 'Hiển thị dày đặc hơn, tối ưu bảng biểu & lịch phân ca nhiều cột',
    previewPxLabel: '12px',
    rootClass: 'font-scale-small',
  },
  {
    id: 'normal',
    label: 'Mặc định (Tiêu chuẩn)',
    shortLabel: 'Vừa',
    percentLabel: '100%',
    description: 'Cân đối chuẩn HIS Bệnh viện, hài hòa giữa mật độ và độ rõ',
    previewPxLabel: '13px',
    rootClass: 'font-scale-normal',
  },
  {
    id: 'large',
    label: 'Lớn (Dễ đọc)',
    shortLabel: 'Lớn',
    percentLabel: '112.5%',
    description: 'Chữ to rõ hơn, dễ quan sát trên máy tính bảng & phòng đọc kết quả',
    previewPxLabel: '15px',
    rootClass: 'font-scale-large',
  },
  {
    id: 'xlarge',
    label: 'Rất lớn (Thị lực cao)',
    shortLabel: 'R.Lớn',
    percentLabel: '125%',
    description: 'Tối đa độ dễ đọc, hỗ trợ ca trực đêm và người cần chữ lớn',
    previewPxLabel: '16.5px',
    rootClass: 'font-scale-xlarge',
  },
];

const VALID_FONT_SCALES = new Set<FontScaleMode>(['small', 'normal', 'large', 'xlarge']);
const ALL_FONT_SCALE_CLASSES = FONT_SCALE_PRESETS.map((p) => p.rootClass);

export function normalizeFontScale(raw: unknown): FontScaleMode {
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase() as FontScaleMode;
    if (VALID_FONT_SCALES.has(trimmed)) {
      return trimmed;
    }
  }
  return DEFAULT_FONT_SCALE;
}

export function getFontScalePreset(mode: FontScaleMode): FontScalePreset {
  return FONT_SCALE_PRESETS.find((p) => p.id === mode) || FONT_SCALE_PRESETS[1];
}

export function readLocalFontScale(): FontScaleMode {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return DEFAULT_FONT_SCALE;
    return normalizeFontScale(window.localStorage.getItem(FONT_SCALE_STORAGE_KEY));
  } catch {
    return DEFAULT_FONT_SCALE;
  }
}

export function writeLocalFontScale(mode: FontScaleMode): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(FONT_SCALE_STORAGE_KEY, normalizeFontScale(mode));
  } catch {
    // ignore storage errors
  }
}

export function applyFontScaleToDocument(mode: FontScaleMode): void {
  if (typeof document === 'undefined') return;
  const normalized = normalizeFontScale(mode);
  const root = document.documentElement;
  root.classList.remove(...ALL_FONT_SCALE_CLASSES);
  root.classList.add(getFontScalePreset(normalized).rootClass);
}
