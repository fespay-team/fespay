import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as afterRequests } from 'node:timers/promises';
import { observeRegistrationPolicy, registrationPolicy, termsLink, type Registration } from '../registration';

const checkedAt = new Date(0).toISOString();

test('only the versioned, same-origin registration page enables sign-up', () => {
  for (const url of [undefined, '', '//other.test', '/\\other.test', 'http://test', 'javascript:void(0)', 'https://u:p@site.test/']) {
    assert.equal(termsLink(url), undefined);
  }
  for (const url of ['/terms', 'https://site.test/terms', '/terms/registration/1?x', '/terms/registration/00']) {
    assert.equal(termsLink(url), undefined);
  }
  assert.equal(termsLink('/terms/registration/1'), '/terms/registration/1');
});

test('a new registration fails closed for missing, inconsistent or outdated client policy', () => {
  const policy = { current_revision: 2, minimum_write_revision: 1, recovery_revision: 1,
    recovery_operations: ['loginEmail'], checked_at: checkedAt };
  assert.equal(registrationPolicy(policy), 'available');
  assert.equal(registrationPolicy({ ...policy, minimum_write_revision: 2 }), 'outdated');
  for (const operations of [[null], [], ['loginEmail', 'loginEmail'], ['not valid'], ['a'.repeat(101)]]) {
    assert.equal(registrationPolicy({ ...policy, recovery_operations: operations }), 'unavailable');
  }
  for (const invalid of [undefined, {}, { ...policy, minimum_write_revision: 3 }, { ...policy, checked_at: 'bad' }]) {
    assert.equal(registrationPolicy(invalid), 'unavailable');
  }
});

test('policy errors distinguish an unreadable reply, a timeout and a connection failure', async t => {
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' as const });
  const states: Registration['policy'][] = [];
  const replies = [
    new Response('not JSON'),
    new Response('{', { headers: { 'Content-Type': 'application/json' } }),
    new DOMException('deadline', 'TimeoutError'),
    new TypeError('offline'),
  ];
  t.mock.method(globalThis, 'fetch', async () => {
    const reply = replies.shift();
    if (reply instanceof Response) return reply;
    throw reply;
  });
  t.after(observeRegistrationPolicy(state => states.push(state), page, new EventTarget()).stop);
  for (const kind of ['unavailable', 'unavailable', 'timeout', 'network']) {
    await afterRequests();
    const state = states.at(-1);
    assert.ok(typeof state === 'object');
    assert.equal(state.issue.kind, kind);
    if (kind !== 'network') await state.retry();
  }
});

test('policy retries respect Retry-After on manual retry, tab return and reconnect', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const fetcher = t.mock.method(globalThis, 'fetch', async () => {
    if (!now) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    return Response.json({
      current_revision: 1, minimum_write_revision: 1, recovery_revision: 1,
      recovery_operations: ['loginEmail'], checked_at: checkedAt,
    });
  });
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' as const });
  const events = new EventTarget();
  const states: Registration['policy'][] = [];
  const { stop, refresh } = observeRegistrationPolicy(state => states.push(state), page, events);
  t.after(stop);
  await afterRequests();
  const blocked = states.at(-1);
  assert.ok(typeof blocked === 'object' && blocked.issue.kind === 'rate_limited');
  now = 59_999;
  await refresh();
  events.dispatchEvent(new Event('online'));
  page.dispatchEvent(new Event('visibilitychange'));
  events.dispatchEvent(new Event('focus'));
  await blocked.retry();
  assert.equal(fetcher.mock.callCount(), 1);
  assert.equal(states.at(-1), blocked);
  now++;
  await blocked.retry();
  assert.equal(fetcher.mock.callCount(), 2);
  assert.equal(states.at(-1), 'available');
});

function policyResponse(minimum: number) {
  return Response.json({
    current_revision: 2, minimum_write_revision: minimum, recovery_revision: 1,
    recovery_operations: ['loginEmail'], checked_at: checkedAt,
  });
}

test('returning from the terms link with focus alone rechecks before allowing registration', async t => {
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' as const });
  const events = new EventTarget();
  const states: Registration['policy'][] = [];
  let minimum = 1;
  const fetcher = t.mock.method(globalThis, 'fetch', async () => policyResponse(minimum));
  const { stop } = observeRegistrationPolicy(state => states.push(state), page, events);
  await afterRequests();
  assert.equal(states.at(-1), 'available');

  events.dispatchEvent(new Event('blur'));
  minimum = 2;
  events.dispatchEvent(new Event('focus'));
  assert.equal(states.at(-1), 'checking');
  await afterRequests();
  assert.equal(states.at(-1), 'outdated');
  assert.equal(fetcher.mock.callCount(), 2);

  stop();
  events.dispatchEvent(new Event('focus'));
  assert.equal(fetcher.mock.callCount(), 2);
});

test('visibility and focus share one check, but another return supersedes its pending response', async t => {
  const page = Object.assign(new EventTarget(), { visibilityState: 'hidden' as DocumentVisibilityState });
  const events = new EventTarget();
  const states: Registration['policy'][] = [];
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const fetcher = t.mock.method(globalThis, 'fetch', async () => policyResponse(2));
  fetcher.mock.mockImplementationOnce(() => pending);
  t.after(observeRegistrationPolicy(state => states.push(state), page, events).stop);
  events.dispatchEvent(new Event('focus'));
  assert.equal(fetcher.mock.callCount(), 0);

  page.visibilityState = 'visible';
  page.dispatchEvent(new Event('visibilitychange'));
  events.dispatchEvent(new Event('focus'));
  assert.equal(fetcher.mock.callCount(), 1);
  events.dispatchEvent(new Event('blur'));
  events.dispatchEvent(new Event('focus'));
  assert.equal(fetcher.mock.callCount(), 2);
  await afterRequests();
  assert.equal(states.at(-1), 'outdated');

  finish(policyResponse(1));
  await afterRequests();
  assert.equal(states.at(-1), 'outdated');
  assert.ok(!states.includes('available'));
});

test('a stale policy response cannot re-enable registration after a newer update requirement', async t => {
  const policy = {
    current_revision: 2, minimum_write_revision: 2, recovery_revision: 1,
    recovery_operations: ['loginEmail'], checked_at: checkedAt,
  };
  let finish!: (value: Response) => void;
  const first = new Promise<Response>(resolve => { finish = resolve; });
  const fetcher = t.mock.method(globalThis, 'fetch', async () => Response.json(policy));
  fetcher.mock.mockImplementationOnce(() => first);
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' as const });
  const states: Registration['policy'][] = [];
  const { stop, refresh } = observeRegistrationPolicy(state => states.push(state), page, new EventTarget());
  t.after(stop);
  await refresh();
  assert.equal(states.at(-1), 'outdated');
  finish(Response.json({ ...policy, minimum_write_revision: 1 }));
  await afterRequests();
  assert.equal(states.at(-1), 'outdated');
  assert.ok(!states.includes('available'));
});
