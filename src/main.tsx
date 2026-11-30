import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import './services/pwaInstallService';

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

  const { default: App } = await import('./App.tsx');
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}

void bootstrap();
