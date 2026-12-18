/**
 * Runtime PWA helper utilities:
 * - Detect standalone installation state
 * - Detect iOS / iPadOS and embedded in-app browsers (Telegram, Zalo, Facebook)
 * - Clean up any runtime caches on user logout without removing static app-shell assets
 */

export function isRunningStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const mediaMatch =
    typeof window.matchMedia === 'function' &&
    (window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: fullscreen)').matches);
  const iosStandalone = (window.navigator as { standalone?: boolean }).standalone === true;
  return Boolean(mediaMatch || iosStandalone);
}

export function detectIOSDevice(userAgent?: string, platform?: string, maxTouchPoints?: number): boolean {
  if (typeof navigator === 'undefined' && !userAgent) return false;
  const ua = userAgent ?? navigator.userAgent ?? '';
  const plat = platform ?? navigator.platform ?? '';
  const touch = maxTouchPoints ?? navigator.maxTouchPoints ?? 0;

  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  if (plat === 'MacIntel' && touch > 1) return true;
  return false;
}

export function detectAndroidDevice(userAgent?: string): boolean {
  if (typeof navigator === 'undefined' && !userAgent) return false;
  const ua = userAgent ?? navigator.userAgent ?? '';
  return /Android/i.test(ua);
}

export function detectInAppBrowser(userAgent?: string): string | null {
  if (typeof navigator === 'undefined' && !userAgent) return null;
  const ua = userAgent ?? navigator.userAgent ?? '';
  if (/Telegram/i.test(ua)) return 'Telegram';
  if (/Zalo/i.test(ua)) return 'Zalo';
  if (/FBAN|FBAV/i.test(ua)) return 'Facebook';
  if (/Messenger/i.test(ua)) return 'Messenger';
  if (/Instagram/i.test(ua)) return 'Instagram';
  if (/\bLine\//i.test(ua)) return 'LINE';
  return null;
}

export function isIOSSafariBrowser(userAgent?: string): boolean {
  if (typeof navigator === 'undefined' && !userAgent) return false;
  const ua = userAgent ?? navigator.userAgent ?? '';
  const isIOS = detectIOSDevice(ua);
  if (!isIOS) return false;
  const isOtherBrowser = /CriOS|FxiOS|EdgiOS|OPiOS|Telegram|Zalo|FBAN|FBAV/i.test(ua);
  return !isOtherBrowser && /Safari/i.test(ua);
}

export async function clearProtectedRuntimeCaches(): Promise<void> {
  if (typeof window === 'undefined' || !('caches' in window)) return;
  try {
    const cacheNames = await window.caches.keys();
    await Promise.all(
      cacheNames.map(async (name) => {
        if (name.includes('api') || name.includes('runtime')) {
          await window.caches.delete(name);
          return;
        }
        const cache = await window.caches.open(name);
        const requests = await cache.keys();
        await Promise.all(
          requests
            .filter((req) => {
              try {
                const u = new URL(req.url);
                return u.pathname.startsWith('/api/');
              } catch {
                return false;
              }
            })
            .map((req) => cache.delete(req))
        );
      })
    );
  } catch {
    // ignore CacheStorage cleanup errors in restricted/incognito contexts
  }
}

export async function copyCurrentUrl(urlOverride?: string): Promise<boolean> {
  if (typeof window === 'undefined' && !urlOverride) return false;
  const targetUrl = urlOverride || window.location.href;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(targetUrl);
      return true;
    }
  } catch {
    // fall through to textarea copy fallback
  }

  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = targetUrl;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    const copied = document.execCommand('copy');
    document.body.removeChild(textarea);
    return copied;
  } catch {
    return false;
  }
}

