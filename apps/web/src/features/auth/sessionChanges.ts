// A session cookie is HttpOnly. Signal possible changes between live app tabs,
// without sending an identifier or making a request that extends the session.
export function observeSessionChanges(invalidate: () => void) {
  if (typeof window === 'undefined' || !window.BroadcastChannel) return;

  let channel: BroadcastChannel;
  try {
    channel = new window.BroadcastChannel('fespay.auth');
  } catch {
    // Storage isolation may disable channels. Lifecycle invalidation still applies.
    return;
  }
  channel.onmessage = event => {
    if (event.data === 'invalidate') invalidate();
  };

  // Include writes made outside React in the other tab. Do not replay historic
  // requests or send anything for the context/session reads that follow a login.
  let observer: PerformanceObserver | undefined;
  if (window.PerformanceObserver?.supportedEntryTypes?.includes('resource')) {
    const login = window.location.origin + '/v1/auth/email/login';
    const reset = window.location.origin + '/v1/auth/email/password-reset';
    const revoke = window.location.origin + '/v1/auth/sessions/revoke';
    observer = new window.PerformanceObserver(list => {
      for (const entry of list.getEntriesByType('resource')) {
        if (entry.name !== login && entry.name !== revoke && entry.name !== reset) continue;
        const { responseStatus } = entry as PerformanceResourceTiming;
        if (responseStatus && responseStatus !== 200 && responseStatus !== 202) continue;
        // BroadcastChannel never delivers our own message back to this instance.
        channel.postMessage('invalidate');
        break;
      }
    });
    observer.observe({ entryTypes: ['resource'] });
  }
  return () => {
    observer?.disconnect();
    channel.close();
  };
}
