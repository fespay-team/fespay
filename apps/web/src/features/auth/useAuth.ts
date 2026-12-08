import { useEffect, useState, useSyncExternalStore } from 'react';
import { createAuthController } from './controller';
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
  const invalidateKnownContext = () => {
    const { status } = controller.getSnapshot();
    if (status === 'ready' || status === 'session-loading') controller.invalidate();
  };
  const visibilityChanged = () => {
    if (page.visibilityState === 'hidden') controller.invalidate();
    else invalidateKnownContext();
  };
  windowEvents.addEventListener('focus', invalidateKnownContext);
  windowEvents.addEventListener('online', invalidateKnownContext);
  page.addEventListener('visibilitychange', visibilityChanged);
  // A restored background tab must not count as a user opening the app.
  if (page.visibilityState === 'visible') void controller.refresh();
  else controller.invalidate();
  return () => {
    unsubscribe();
    clearTimeout(timer);
    windowEvents.removeEventListener('focus', invalidateKnownContext);
    windowEvents.removeEventListener('online', invalidateKnownContext);
    page.removeEventListener('visibilitychange', visibilityChanged);
    controller.invalidate();
  };
}

export function useAuth(adapter: AuthAdapter) {
  const [controller] = useState(() => createAuthController(adapter));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  useEffect(() => observeAuth(controller), [controller]);
  return { state, refresh: controller.refresh };
}
