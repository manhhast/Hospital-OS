import {
  detectAndroidDevice,
  detectIOSDevice,
  detectInAppBrowser,
  isIOSSafariBrowser,
  isRunningStandalone,
} from '../utils/pwaUtils';

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
  prompt(): Promise<void>;
}

export interface PWAInstallSnapshot {
  isStandalone: boolean;
  isInstalled: boolean;
  isIOS: boolean;
  isIOSSafari: boolean;
  isAndroid: boolean;
  inAppBrowser: string | null;
  canPromptNative: boolean;
  isDismissed: boolean;
  isInstalling: boolean;
}

const DISMISS_STORAGE_KEY = 'cls_pwa_install_dismissed_v1';

class PWAInstallService {
  private deferredPrompt: BeforeInstallPromptEvent | null = null;
  private listeners = new Set<() => void>();
  private initialized = false;
  private snapshot: PWAInstallSnapshot;

  constructor() {
    this.snapshot = this.computeInitialSnapshot();
    this.init();
  }

  private readDismissed(): boolean {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem(DISMISS_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }

  private computeInitialSnapshot(): PWAInstallSnapshot {
    const standalone = isRunningStandalone();
    return {
      isStandalone: standalone,
      isInstalled: standalone,
      isIOS: detectIOSDevice(),
      isIOSSafari: isIOSSafariBrowser(),
      isAndroid: detectAndroidDevice(),
      inAppBrowser: detectInAppBrowser(),
      canPromptNative: false,
      isDismissed: this.readDismissed(),
      isInstalling: false,
    };
  }

  public init(): void {
    if (this.initialized || typeof window === 'undefined') return;
    this.initialized = true;

    window.addEventListener('beforeinstallprompt', (event: Event) => {
      event.preventDefault();
      this.deferredPrompt = event as BeforeInstallPromptEvent;
      this.updateSnapshot({
        canPromptNative: true,
        isInstalled: isRunningStandalone(),
      });
    });

    window.addEventListener('appinstalled', () => {
      this.deferredPrompt = null;
      this.updateSnapshot({
        isInstalled: true,
        isStandalone: isRunningStandalone(),
        canPromptNative: false,
        isInstalling: false,
      });
    });

    if (typeof window.matchMedia === 'function') {
      const mql = window.matchMedia('(display-mode: standalone)');
      const handleModeChange = () => {
        const standalone = isRunningStandalone();
        this.updateSnapshot({
          isStandalone: standalone,
          isInstalled: standalone || this.snapshot.isInstalled,
        });
      };
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', handleModeChange);
      } else if (typeof mql.addListener === 'function') {
        mql.addListener(handleModeChange);
      }
    }
  }

  private updateSnapshot(partial: Partial<PWAInstallSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...partial };
    this.listeners.forEach((listener) => listener());
  }

  public getSnapshot(): PWAInstallSnapshot {
    return this.snapshot;
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public dismissTip(): void {
    try {
      window.localStorage.setItem(DISMISS_STORAGE_KEY, '1');
    } catch {
      // ignore storage quota/privacy mode errors
    }
    this.updateSnapshot({ isDismissed: true });
  }

  public async promptNativeInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
    if (!this.deferredPrompt) return 'unavailable';
    this.updateSnapshot({ isInstalling: true });
    try {
      await this.deferredPrompt.prompt();
      const choice = await this.deferredPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        this.deferredPrompt = null;
        this.updateSnapshot({
          isInstalled: true,
          canPromptNative: false,
          isInstalling: false,
        });
        return 'accepted';
      }
      this.updateSnapshot({ isInstalling: false });
      return 'dismissed';
    } catch {
      this.updateSnapshot({ isInstalling: false });
      return 'unavailable';
    }
  }
}

export const pwaInstallService = new PWAInstallService();
