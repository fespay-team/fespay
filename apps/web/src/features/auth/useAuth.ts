import { useEffect, useState, useSyncExternalStore } from 'react';
import { createAuthController } from './controller';
import { observeSessionChanges } from './sessionChanges';
import type { AuthAdapter } from './contracts';

/** The context GET counts as session activity: passive events only discard local state. */
export function observeAuth(
  controller: ReturnType<typeof createAuthController>,
  windowEvents: EventTarget = window,
  page: EventTarget & Pick<Document, 'visibilityState'> = document,
) {
  let timer: ReturnType<typeof setTimeout>;
  const scheduleExpiry = () => {
    clearTimeout(timer);
    const snapshot = controller.getSnapshot();
    if (snapshot.status !== 'ready' && snapshot.status !== 'session-loading') return;
    const challengeDeadline = snapshot.status === 'ready' ? snapshot.challengeExpiresAt : undefined;
    const deadline = Math.min(snapshot.expiresAt, challengeDeadline ?? Infinity);
    const expireWhenDue = () => {
      if (controller.getSnapshot() !== snapshot) return;
      const remaining = deadline - performance.now();
      if (remaining <= 0) controller.invalidate(snapshot);
      else timer = setTimeout(expireWhenDue, Math.min(Math.ceil(remaining), 2_147_483_647));
    };
    expireWhenDue();
  };
  const unsubscribe = controller.subscribe(scheduleExpiry);
  // The cookie can change even while the first context read is still pending.
  // Never let a response started before a lifecycle change restore personal data.
  const invalidate = () => controller.invalidate();
  const stopSessionChanges = observeSessionChanges(invalidate);
  const onPageShow = (event: Event) => {
    if ('persisted' in event && event.persisted === true) invalidate();
  };
  windowEvents.addEventListener('focus', invalidate);
  windowEvents.addEventListener('online', invalidate);
  windowEvents.addEventListener('pagehide', invalidate);
  windowEvents.addEventListener('pageshow', onPageShow);
  page.addEventListener('visibilitychange', invalidate);
  // A restored background tab must not count as a user opening the app.
  if (page.visibilityState === 'visible') void controller.refresh();
  else controller.invalidate();
  return () => {
    stopSessionChanges?.();
    unsubscribe();
    clearTimeout(timer);
    windowEvents.removeEventListener('focus', invalidate);
    windowEvents.removeEventListener('online', invalidate);
    windowEvents.removeEventListener('pagehide', invalidate);
    windowEvents.removeEventListener('pageshow', onPageShow);
    page.removeEventListener('visibilitychange', invalidate);
    controller.invalidate();
  };
}

export function useAuth(adapter: AuthAdapter) {
  const [controller] = useState(() => createAuthController(adapter));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  useEffect(() => observeAuth(controller), [controller]);
  return {
    state, refresh: controller.refresh, login: controller.login, submitEmail: controller.submitEmail,
    rejectedTermsVersion: controller.rejectedTermsVersion,
  };
}
