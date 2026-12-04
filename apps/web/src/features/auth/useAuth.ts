import { useEffect, useState, useSyncExternalStore } from 'react';
import { createAuthController } from './controller';
import type { AuthAdapter } from './contracts';

export function useAuth(adapter: AuthAdapter) {
  const [controller] = useState(() => createAuthController(adapter));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  useEffect(() => {
    void controller.refresh();
    const resume = () => { if (document.visibilityState === 'visible') void controller.refresh(); };
    const visibility = () => {
      if (document.visibilityState === 'hidden') controller.clear();
      else resume();
    };
    window.addEventListener('focus', resume);
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('focus', resume);
      window.removeEventListener('online', resume);
      document.removeEventListener('visibilitychange', visibility);
      controller.clear();
    };
  }, [controller]);
  useEffect(() => {
    if (state.status !== 'ready') return;
    const challengeFirst = state.challengeExpiresAt !== undefined && state.challengeExpiresAt <= state.refreshAt;
    const deadline = challengeFirst ? state.challengeExpiresAt! : state.refreshAt;
    const timer = window.setTimeout(() => {
      if (challengeFirst) controller.expireChallenge();
      else void controller.refresh();
    }, Math.max(0, Math.min(deadline - Date.now(), 2_147_483_647)));
    return () => window.clearTimeout(timer);
  }, [state, controller]);
  return { state, refresh: controller.refresh };
}
