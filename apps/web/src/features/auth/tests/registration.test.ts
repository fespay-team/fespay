import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as afterRequests } from 'node:timers/promises';
import { observeRegistrationPolicy, registrationPolicy, termsLink, type Registration } from '../registration';

const checkedAt = new Date(0).toISOString();

test('registration requires a configured local path or HTTPS terms URL without credentials', () => {
  for (const url of [undefined, '', '//other.test', '/\\other.test', 'http://test', 'javascript:void(0)', 'https://u:p@site.test/']) {
    assert.equal(termsLink(url), undefined);
  }
  assert.equal(termsLink('/terms'), '/terms');
  assert.equal(termsLink('https://site.test/terms'), 'https://site.test/terms');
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
  await blocked.retry();
  assert.equal(fetcher.mock.callCount(), 1);
  assert.equal(states.at(-1), blocked);
  now++;
  await blocked.retry();
  assert.equal(fetcher.mock.callCount(), 2);
  assert.equal(states.at(-1), 'available');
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
