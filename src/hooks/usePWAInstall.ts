import { useEffect, useState } from 'react';
import { pwaInstallService, type PWAInstallSnapshot } from '../services/pwaInstallService';

export function usePWAInstall() {
  const [snapshot, setSnapshot] = useState<PWAInstallSnapshot>(() => pwaInstallService.getSnapshot());

  useEffect(() => {
    setSnapshot(pwaInstallService.getSnapshot());
    return pwaInstallService.subscribe(() => {
      setSnapshot(pwaInstallService.getSnapshot());
    });
  }, []);

  return {
    ...snapshot,
    promptNativeInstall: () => pwaInstallService.promptNativeInstall(),
    dismissTip: () => pwaInstallService.dismissTip(),
  };
}
