import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { getStaticAssetCacheHeaders, PWA_API_DENYLIST_REGEX, PWA_MANIFEST } from '../src/utils/pwaConfig';
import {
  detectAndroidDevice,
  detectIOSDevice,
  detectInAppBrowser,
  isIOSSafariBrowser,
} from '../src/utils/pwaUtils';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('PWA Manifest, Icons & Platform Detection', () => {
  it('configures valid installable Web App Manifest metadata', () => {
    assert.equal(PWA_MANIFEST.id, '/');
    assert.equal(PWA_MANIFEST.start_url, '/');
    assert.equal(PWA_MANIFEST.scope, '/');
    assert.equal(PWA_MANIFEST.display, 'standalone');
    assert.ok(PWA_MANIFEST.short_name && PWA_MANIFEST.short_name.length <= 12);
    assert.ok(PWA_MANIFEST.name && PWA_MANIFEST.name.length > 0);
    assert.ok(PWA_MANIFEST.theme_color);
    assert.ok(PWA_MANIFEST.background_color);
  });

  it('includes 192x192 PNG, 512x512 PNG, and maskable 512x512 PNG icons backed by valid public assets', () => {
    const icons = PWA_MANIFEST.icons ?? [];
    const has192 = icons.some((i) => i.sizes === '192x192' && i.type === 'image/png');
    const has512Any = icons.some(
      (i) => i.sizes === '512x512' && i.type === 'image/png' && i.purpose === 'any'
    );
    const has512Maskable = icons.some(
      (i) => i.sizes === '512x512' && i.type === 'image/png' && i.purpose === 'maskable'
    );

    assert.equal(has192, true);
    assert.equal(has512Any, true);
    assert.equal(has512Maskable, true);

    const publicDir = path.resolve(process.cwd(), 'public');
    for (const icon of icons) {
      const filePath = path.join(publicDir, icon.src.replace(/^\//, ''));
      assert.ok(fs.existsSync(filePath), `Missing icon file: ${filePath}`);
      if (icon.type === 'image/png') {
        const buf = fs.readFileSync(filePath);
        assert.ok(buf.subarray(0, 8).equals(PNG_MAGIC), `Invalid PNG signature in ${icon.src}`);
      }
    }

    const appleTouchPath = path.join(publicDir, 'apple-touch-icon.png');
    assert.ok(fs.existsSync(appleTouchPath), 'Missing public/apple-touch-icon.png');
    const appleBuf = fs.readFileSync(appleTouchPath);
    assert.ok(appleBuf.subarray(0, 8).equals(PNG_MAGIC), 'Invalid PNG signature in apple-touch-icon.png');
  });

  it('denies all /api/* paths from Workbox navigateFallback interception', () => {
    assert.equal(PWA_API_DENYLIST_REGEX.test('/api/v2/state'), true);
    assert.equal(PWA_API_DENYLIST_REGEX.test('/api/db/stream'), true);
    assert.equal(PWA_API_DENYLIST_REGEX.test('/api/files/123'), true);
    assert.equal(PWA_API_DENYLIST_REGEX.test('/'), false);
    assert.equal(PWA_API_DENYLIST_REGEX.test('/index.html'), false);
  });

  it('computes safe Cache-Control & MIME headers for Service Worker, manifest, HTML, and hashed bundles', () => {
    assert.equal(
      getStaticAssetCacheHeaders('/app/dist/sw.js')['Cache-Control'],
      'no-cache, no-store, must-revalidate'
    );
    assert.equal(
      getStaticAssetCacheHeaders('/app/dist/workbox-abc123.js')['Cache-Control'],
      'no-cache, no-store, must-revalidate'
    );
    assert.equal(
      getStaticAssetCacheHeaders('/app/dist/index.html')['Cache-Control'],
      'no-cache, no-store, must-revalidate'
    );

    const manifestHeaders = getStaticAssetCacheHeaders('/app/dist/manifest.webmanifest');
    assert.equal(manifestHeaders['Content-Type'], 'application/manifest+json; charset=utf-8');
    assert.equal(manifestHeaders['Cache-Control'], 'public, max-age=0, must-revalidate');

    assert.equal(
      getStaticAssetCacheHeaders('/app/dist/assets/index-12345.js')['Cache-Control'],
      'public, max-age=31536000, immutable'
    );
  });

  it('accurately detects iOS Safari, iPadOS desktop UA, Android, and embedded in-app browsers', () => {
    const iphoneSafariUA =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
    const iphoneChromeUA =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/125.0.0.0 Mobile/15E148 Safari/604.1';
    const androidChromeUA =
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
    const telegramAndroidUA = `${androidChromeUA} Telegram-Android/10.12`;

    assert.equal(detectIOSDevice(iphoneSafariUA, 'iPhone', 5), true);
    assert.equal(detectIOSDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel', 5), true);
    assert.equal(detectIOSDevice(androidChromeUA, 'Linux aarch64', 5), false);

    assert.equal(isIOSSafariBrowser(iphoneSafariUA), true);
    assert.equal(isIOSSafariBrowser(iphoneChromeUA), false);
    assert.equal(detectAndroidDevice(androidChromeUA), true);

    assert.equal(detectInAppBrowser(telegramAndroidUA), 'Telegram');
    assert.equal(detectInAppBrowser('Zalo/24.05.01'), 'Zalo');
    assert.equal(detectInAppBrowser('Instagram 330.0.0.0'), 'Instagram');
    assert.equal(detectInAppBrowser('Line/14.2.0'), 'LINE');
    assert.equal(detectInAppBrowser(iphoneSafariUA), null);
  });
});

