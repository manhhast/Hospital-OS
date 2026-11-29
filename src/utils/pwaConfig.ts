import type { ManifestOptions } from 'vite-plugin-pwa';

export const PWA_MANIFEST: Partial<ManifestOptions> = {
  id: '/',
  name: 'CLS WorkHub - Khoa Cận Lâm Sàng',
  short_name: 'CLS WorkHub',
  description:
    'Hệ thống Điều hành & Giám sát Chuyên môn Khoa Cận Lâm Sàng - Bệnh viện Đa khoa Sông Thương (ISO 15189:2022)',
  lang: 'vi',
  dir: 'ltr',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  display_override: ['standalone', 'minimal-ui'],
  orientation: 'any',
  theme_color: '#1976D2',
  background_color: '#F4F7FB',
  categories: ['medical', 'productivity', 'business'],
  icons: [
    {
      src: '/pwa-192x192.png',
      sizes: '192x192',
      type: 'image/png',
      purpose: 'any',
    },
    {
      src: '/pwa-512x512.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'any',
    },
    {
      src: '/maskable-icon-512x512.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'maskable',
    },
    {
      src: '/icon.svg',
      sizes: 'any',
      type: 'image/svg+xml',
      purpose: 'any',
    },
  ],
};

export const PWA_API_DENYLIST_REGEX = /^\/api\//;
