import { useEffect, useState } from 'react';
import type { AppStatePayload, QuotaCheckBridge } from '@shared/types';

declare global {
  interface Window {
    quotaCheck: QuotaCheckBridge & { resizePopover: (height: number) => void };
  }
}

export function useAppState(): {
  state: AppStatePayload | null;
  nowMs: number;
} {
  const [state, setState] = useState<AppStatePayload | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    let mounted = true;
    void window.quotaCheck.getState().then((initial) => {
      if (mounted && initial) {
        setState(initial);
      }
    });
    const unsub = window.quotaCheck.onStateChange((next) => {
      if (mounted) {
        setState(next);
      }
    });
    return () => {
      mounted = false;
      unsub();
    };
  }, []);

  useEffect(() => {
    if (!state) return;
    document.documentElement.setAttribute('data-theme', state.resolvedTheme);
    document.body.setAttribute('data-mac', state.platform === 'darwin' ? 'true' : 'false');
  }, [state]);

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  return { state, nowMs };
}
