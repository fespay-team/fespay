import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as afterRequests } from 'node:timers/promises';
import { authIssue, AuthRequestError } from '../authIssues';
import type { AuthAdapter, AuthContext, EmailAction } from '../contracts';
import { createAuthController } from '../controller';
import { formViewFor } from '../formRecovery';
import { observeRegistrationPolicy, registrationPolicy, termsLink, type Registration } from '../registration';
import { contextOnly } from './sessionFixtures';

const anonymous: AuthContext = {
  authenticated: false, authentication_stage: 'ANONYMOUS', csrf_token: 'test-csrf',
  checked_at: new Date(0).toISOString(), expires_at: new Date(60_000).toISOString(),
};
const registration: EmailAction = {
  kind: 'register', displayName: '来場者', email: 'guest@example.test', password: 'one-time password', accepted: true,
};

test('registration requires a configured local path or HTTPS terms URL without credentials', () => {
  for (const url of [undefined, '', '//other.test', '/\\other.test', 'http://test', 'javascript:void(0)', 'https://u:p@site.test/']) {
    assert.equal(termsLink(url), undefined);
  }
  assert.equal(termsLink('/terms'), '/terms');
  assert.equal(termsLink('https://site.test/terms'), 'https://site.test/terms');
});

test('a new registration fails closed for missing, inconsistent or outdated client policy', () => {
  const policy = { current_revision: 2, minimum_write_revision: 1, recovery_revision: 1,
    recovery_operations: ['loginEmail'], checked_at: anonymous.checked_at };
  assert.equal(registrationPolicy(policy), 'available');
  assert.equal(registrationPolicy({ ...policy, minimum_write_revision: 2 }), 'outdated');
  for (const operations of [[null], [], ['loginEmail', 'loginEmail'], ['not valid'], ['a'.repeat(101)]]) {
    assert.equal(registrationPolicy({ ...policy, recovery_operations: operations }), 'unavailable');
  }
  for (const invalid of [undefined, {}, { ...policy, minimum_write_revision: 3 }, { ...policy, checked_at: 'bad' }]) {
    assert.equal(registrationPolicy(invalid), 'unavailable');
  }
});

test('policy retries respect Retry-After on manual retry, tab return and reconnect', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const fetcher = t.mock.method(globalThis, 'fetch', async () => {
    if (!now) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    return Response.json({
      current_revision: 1, minimum_write_revision: 1, recovery_revision: 1,
      recovery_operations: ['loginEmail'], checked_at: anonymous.checked_at,
    });
  });
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' as const });
  const events = new EventTarget();
  const states: Registration['policy'][] = [];
  const stop = observeRegistrationPolicy(state => states.push(state), page, events);
  t.after(stop);
  await afterRequests();
  const blocked = states.at(-1);
  assert.ok(typeof blocked === 'object' && blocked.issue.kind === 'rate_limited');
  now = 59_999;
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
    recovery_operations: ['loginEmail'], checked_at: anonymous.checked_at,
  };
  let finish!: (value: Response) => void;
  const first = new Promise<Response>(resolve => { finish = resolve; });
  const fetcher = t.mock.method(globalThis, 'fetch', async () => Response.json(policy));
  fetcher.mock.mockImplementationOnce(() => first);
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' as const });
  const states: Registration['policy'][] = [];
  t.after(observeRegistrationPolicy(state => states.push(state), page, new EventTarget()));
  page.dispatchEvent(new Event('visibilitychange'));
  await afterRequests();
  assert.equal(states.at(-1), 'outdated');
  finish(Response.json({ ...policy, minimum_write_revision: 1 }));
  await afterRequests();
  assert.equal(states.at(-1), 'outdated');
  assert.ok(!states.includes('available'));
});

function setup(submitEmail: AuthAdapter['submitEmail'], now = () => 0) {
  return createAuthController({ ...contextOnly(async () => anonymous), submitEmail }, now);
}

test('registration owns the request until receipt and never stores the submitted fields or logs in', async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  let posts = 0;
  const controller = setup(async (action, csrf) => {
    posts++;
    assert.deepEqual(action, registration);
    assert.equal(csrf, anonymous.csrf_token);
    return pending;
  });
  await controller.submitEmail(registration);
  assert.equal(posts, 0);
  await controller.refresh();
  const first = controller.submitEmail(registration);
  controller.invalidate();
  await controller.refresh();
  await controller.submitEmail(registration);
  assert.deepEqual(controller.getSnapshot(), { status: 'submitting-email', action: 'register' });
  finish();
  await first;
  controller.invalidate();
  assert.equal(posts, 1);
  assert.deepEqual(controller.getSnapshot(), { status: 'email-complete', action: 'register', completedAt: 0 });
  assert.equal(formViewFor(controller.getSnapshot()), 'discard');
});

test('leaving the form before dispatch prevents registration, verification and resend', async () => {
  for (const action of [registration, { kind: 'verify', token: 'test-token' }, { kind: 'resend', email: registration.email }] as const) {
    let posts = 0;
    const controller = setup(async () => { posts++; });
    await controller.refresh();
    controller.subscribe(() => {
      if (controller.getSnapshot().status === 'submitting-email') controller.invalidate();
    });
    await controller.submitEmail(action);
    assert.equal(controller.getSnapshot().status, 'stale');
    assert.equal(posts, 0);
  }
});

test('an expired context and a 429 never trigger a replay when the user returns', async () => {
  let now = 0;
  let posts = 0;
  const controller = setup(async () => {
    posts++;
    throw new AuthRequestError(authIssue('rate_limited', now + 60_000));
  }, () => now);
  await controller.refresh();
  now = 60_000;
  await controller.submitEmail(registration);
  assert.equal(controller.getSnapshot().status, 'stale');
  await controller.refresh();
  await controller.submitEmail(registration);
  controller.invalidate();
  await controller.refresh();
  assert.equal(controller.getSnapshot().status, 'error');
  now += 60_000;
  await controller.refresh();
  assert.equal(controller.getSnapshot().status, 'ready');
  assert.equal(posts, 1);
});
