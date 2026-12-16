import { useEffect, useRef, useState } from 'react';
import { clientRevision, readJsonResponse } from './authHttp';
import { authIssue, AuthRequestError, rateLimitIssue } from './authIssues';
import type { AuthIssue, EmailAction } from './contracts';
import { hasOnlyKeys } from './responseChecks';
import { isUtc } from './utcTime';

export interface Registration {
  termsUrl: string;
  policy: 'checking' | 'available' | 'outdated' | { issue: AuthIssue; retry: () => Promise<void> };
  submit: (input: Extract<EmailAction, { kind: 'register' }>) => Promise<void>;
}

export function termsLink(value?: string) {
  if (!value || /[\s\\]/.test(value)) return;
  if (/^\/[^/]/.test(value)) return value;
  if (!value.startsWith('https://') || !URL.canParse(value)) return;
  const url = new URL(value);
  if (!url.username && !url.password) return url.href;
}

export function registrationPolicy(value: unknown): 'available' | 'outdated' | 'unavailable' {
  if (!hasOnlyKeys(value, ['minimum_write_revision', 'current_revision', 'recovery_revision', 'recovery_operations', 'checked_at'])) {
    return 'unavailable';
  }
  const { current_revision: current, minimum_write_revision: minimum, recovery_operations: operations } = value;
  if (!Array.isArray(operations) || !operations.length || operations.length > 200
    || new Set(operations).size !== operations.length
    || !operations.every(name => typeof name === 'string' && /^[a-z][A-Za-z0-9]{0,99}$/.test(name))) {
    return 'unavailable';
  }
  if (typeof minimum !== 'number' || !Number.isInteger(minimum) || minimum < 1
    || typeof current !== 'number' || !Number.isInteger(current) || current < minimum || current > 2_147_483_647
    || value.recovery_revision !== 1 || !isUtc(value.checked_at)) return 'unavailable';
  return minimum > clientRevision ? 'outdated' : 'available';
}

// Keep the server's deadline even when the user switches tabs or comes back online.
export function observeRegistrationPolicy(
  publish: (policy: Registration['policy']) => void,
  page: EventTarget & Pick<Document, 'visibilityState'> = document,
  events: EventTarget = window,
) {
  let request: AbortController | undefined;
  let retryAt = 0;
  let checkingReturn = false;

  function refresh() { return check('refresh'); }
  function onReturn() { void check('return'); }
  function onBlur() { checkingReturn = false; }

  async function check(reason: 'refresh' | 'return') {
    if (performance.now() < retryAt) return;
    const visible = page.visibilityState === 'visible';
    // A tab can emit both visibilitychange and focus. A new blur ends that return.
    if (visible && reason === 'return' && checkingReturn) return;
    checkingReturn = visible && reason === 'return';
    request?.abort();
    publish('checking');
    if (!visible) return;
    const current = new AbortController();
    request = current;
    try {
      const response = await fetch('/v1/client-policy', {
        cache: 'no-store', credentials: 'omit', redirect: 'error',
        signal: AbortSignal.any([current.signal, AbortSignal.timeout(10_000)]),
      });
      if (current.signal.aborted) return;
      if (response.status === 429) {
        const issue = rateLimitIssue(response.headers.get('Retry-After'));
        retryAt = issue.retryAt ?? Infinity;
        publish({ issue, retry: refresh });
        return;
      }
      const result = response.status === 200 ? registrationPolicy(await readJsonResponse(response)) : 'unavailable';
      if (current.signal.aborted) return;
      publish(result === 'unavailable' ? { issue: authIssue('unavailable'), retry: refresh } : result);
    } catch (error) {
      if (current.signal.aborted) return;
      const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
      const issue = error instanceof AuthRequestError
        ? authIssue('unavailable')
        : authIssue(timedOut ? 'timeout' : 'network');
      publish({ issue, retry: refresh });
    } finally {
      if (request === current) checkingReturn = false;
    }
  }
  void refresh();
  page.addEventListener('visibilitychange', onReturn);
  events.addEventListener('focus', onReturn);
  events.addEventListener('blur', onBlur);
  events.addEventListener('online', refresh);
  function stop() {
    request?.abort();
    page.removeEventListener('visibilitychange', onReturn);
    events.removeEventListener('focus', onReturn);
    events.removeEventListener('blur', onBlur);
    events.removeEventListener('online', refresh);
  }
  return { refresh, stop };
}

export function useRegistrationPolicy(enabled: boolean, updateRequired: boolean) {
  const [policy, setPolicy] = useState<Registration['policy']>('checking');
  const observer = useRef<ReturnType<typeof observeRegistrationPolicy> | null>(null);
  useEffect(() => {
    if (!enabled) return;
    observer.current = observeRegistrationPolicy(setPolicy);
    return () => {
      observer.current?.stop();
      observer.current = null;
    };
  }, [enabled]);
  useEffect(() => {
    if (updateRequired) void observer.current?.refresh();
  }, [updateRequired]);
  return policy;
}
