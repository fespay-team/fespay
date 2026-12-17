import { useEffect, useState, useSyncExternalStore } from 'react';
import { createAuthController } from './controller';
import { observeSessionChanges } from './sessionChanges';
import type { AuthAdapter } from './contracts';

/** The context GET counts as session activity: passive events only discard local state. */
export function observeAuth(
  controller: ReturnType<typeof createAuthController>,
  windowEvents: EventTarget = window,
  page: EventTarget & Pick<Document, 'visibilityState'> = document,
  { clearLink, discardDraft }: { clearLink?: () => void; discardDraft?: () => void } = {},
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
  // A tab switch to read terms may keep the draft. History and session changes
  // must clear it even if the controller is already stale or waiting for a retry.
  const discardForm = () => {
    clearLink?.();
    discardDraft?.();
    controller.invalidate(undefined, 'discard-form');
  };
  const stopSessionChanges = observeSessionChanges(discardForm, controller);
  const onPageShow = (event: Event) => {
    if ('persisted' in event && event.persisted === true) discardForm();
  };
  windowEvents.addEventListener('focus', invalidate);
  windowEvents.addEventListener('online', invalidate);
  windowEvents.addEventListener('pagehide', discardForm);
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
    windowEvents.removeEventListener('pagehide', discardForm);
    windowEvents.removeEventListener('pageshow', onPageShow);
    page.removeEventListener('visibilitychange', invalidate);
    controller.invalidate();
  };
}

export function useAuth(adapter: AuthAdapter, clearLink?: () => void) {
  const [controller] = useState(() => createAuthController(adapter));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [draftKey, setDraftKey] = useState(0);
  useEffect(() => observeAuth(controller, window, document, {
    clearLink,
    discardDraft: () => setDraftKey(key => key + 1),
  }), [controller, clearLink]);
  return {
    state, draftKey, refresh: controller.refresh, login: controller.login, logout: controller.logout,
    submitEmail: controller.submitEmail,
    rejectedTermsVersion: controller.rejectedTermsVersion,
  };
}
