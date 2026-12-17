import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import './services/pwaInstallService';
import { applyFontScaleToDocument, readLocalFontScale } from './utils/fontScale';

applyFontScaleToDocument(readLocalFontScale());

async function ensureDevRefreshSafety(): Promise<boolean> {
  if (typeof window === 'undefined') return true;

  if ('serviceWorker' in navigator) {
    try {
      const registrations = await navigator.serviceWorker.getRegistrations();
      if (registrations.length > 0) {
        await Promise.all(registrations.map((reg) => reg.unregister()));
        if ('caches' in window) {
          const cacheKeys = await caches.keys();
          await Promise.all(
            cacheKeys
              .filter((key) => key.startsWith('workbox-') || key.includes('precache'))
              .map((key) => caches.delete(key))
          );
        }
        if (!(window as unknown as { $RefreshReg$?: unknown }).$RefreshReg$) {
          try {
            if (!window.sessionStorage.getItem('cls_dev_sw_cleaned')) {
              window.sessionStorage.setItem('cls_dev_sw_cleaned', '1');
              window.location.reload();
              return false;
            }
          } catch {
            // ignore storage errors and fall through to runtime preamble recovery
          }
        }
      }
    } catch {
      // ignore dev service worker cleanup failures
    }
  }

  const win = window as unknown as {
    $RefreshReg$?: () => void;
    $RefreshSig$?: () => (type: unknown) => unknown;
    __vite_plugin_react_preamble_installed__?: boolean;
  };

  if (win.$RefreshReg$) {
    try {
      window.sessionStorage.removeItem('cls_dev_sw_cleaned');
    } catch {
      // ignore storage errors
    }
    return true;
  }

  try {
    const refreshPath = '/@react-refresh';
    const refreshMod = (await import(/* @vite-ignore */ refreshPath)) as {
      injectIntoGlobalHook?: (globalObj: Window) => void;
    };
    refreshMod.injectIntoGlobalHook?.(window);
    win.$RefreshReg$ = () => {};
    win.$RefreshSig$ = () => (type: unknown) => type;
    win.__vite_plugin_react_preamble_installed__ = true;
  } catch {
    // ignore fallback preamble init failures
  }

  return true;
}

const APP_IMPORT_RELOAD_KEY = 'cls_app_import_reloaded';

async function loadAppWithRetry(maxAttempts = 4): Promise<typeof import('./App.tsx')['default']> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const mod = await import('./App.tsx');
      try {
        window.sessionStorage.removeItem(APP_IMPORT_RELOAD_KEY);
      } catch {
        // ignore storage errors
      }
      return mod.default;
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 500));
      }
    }
  }
  throw lastError;
}

function renderBootstrapFallback(error: unknown): void {
  const rootEl = document.getElementById('root');
  if (!rootEl) return;
  const message = error instanceof Error ? error.message : String(error || 'Lỗi không xác định');
  rootEl.innerHTML = '';

  const wrapper = document.createElement('div');
  wrapper.className = 'min-h-dvh flex items-center justify-center bg-[#F4F7FB] p-4 font-sans text-[#263445]';

  const card = document.createElement('div');
  card.className = 'max-w-md w-full bg-white border border-[#DFE7F0] rounded-2xl p-6 shadow-sm text-center space-y-4';

  const title = document.createElement('h1');
  title.className = 'text-base font-bold text-[#155A9C]';
  title.textContent = 'Không thể tải giao diện ứng dụng';

  const desc = document.createElement('p');
  desc.className = 'text-xs text-[#718096] leading-relaxed';
  desc.textContent = `Kết nối tới máy chủ phát triển tạm thời bị gián đoạn (${message}). Vui lòng tải lại trang.`;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'px-4 py-2 bg-[#1976D2] hover:bg-[#155A9C] text-white rounded-lg text-xs font-bold cursor-pointer';
  btn.textContent = 'Tải lại ứng dụng';
  btn.addEventListener('click', () => window.location.reload());

  card.append(title, desc, btn);
  wrapper.appendChild(card);
  rootEl.appendChild(wrapper);
}

async function bootstrap(): Promise<void> {
  if (import.meta.env.DEV) {
    const shouldMount = await ensureDevRefreshSafety();
    if (!shouldMount) return;
  } else if (import.meta.env.PROD && typeof window !== 'undefined' && 'serviceWorker' in navigator) {
    const { registerSW } = await import('virtual:pwa-register');
    registerSW({
      immediate: true,
      onRegisterError(error) {
        console.warn('[PWA] Service worker registration skipped:', error);
      },
    });
  }

  try {
    const App = await loadAppWithRetry(4);
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <App />
      </StrictMode>
    );
  } catch (error) {
    if (import.meta.env.DEV && typeof window !== 'undefined') {
      try {
        if (!window.sessionStorage.getItem(APP_IMPORT_RELOAD_KEY)) {
          window.sessionStorage.setItem(APP_IMPORT_RELOAD_KEY, '1');
          window.location.reload();
          return;
        }
      } catch {
        // ignore storage errors and show fallback UI
      }
    }
    console.warn('[Bootstrap] Failed to load App module:', error);
    renderBootstrapFallback(error);
  }
}

void bootstrap();
