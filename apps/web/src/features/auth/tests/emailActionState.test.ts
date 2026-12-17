import assert from 'node:assert/strict';
import test from 'node:test';
import { authIssue, AuthRequestError } from '../authIssues';
import { createAuthAdapter } from '../api';
import type { AuthAdapter, AuthContext, EmailAction } from '../contracts';
import { createAuthController } from '../controller';
import { formViewFor } from '../formRecovery';
import { contextOnly } from './sessionFixtures';

const anonymous: AuthContext = {
  authenticated: false, authentication_stage: 'ANONYMOUS', csrf_token: 'test-csrf',
  checked_at: new Date(0).toISOString(), expires_at: new Date(60_000).toISOString(),
};
const registration: EmailAction = {
  kind: 'register', termsVersion: '1', displayName: '来場者', email: 'guest@example.test', password: 'one-time password', accepted: true,
};

function setup(submitEmail: AuthAdapter['submitEmail'], now = () => 0) {
  return createAuthController({ ...contextOnly(async () => anonymous), submitEmail }, now);
}

test('a 409 invalidates the rejected version and never retries or retains credentials automatically', async () => {
  const versions: string[] = [];
  const controller = setup(async action => {
    assert.equal(action.kind, 'register');
    versions.push(action.termsVersion);
    if (action.termsVersion === '1') throw new AuthRequestError(authIssue('terms_changed'));
  });
  await controller.refresh();
  await controller.submitEmail(registration);
  assert.equal(controller.rejectedTermsVersion, '1');
  assert.deepEqual(controller.getSnapshot(), { status: 'stale', checkingAnonymous: true });
  await controller.refresh();
  await controller.submitEmail(registration);
  assert.deepEqual(versions, ['1']);
  await controller.submitEmail({ ...registration, termsVersion: '2' });
  assert.deepEqual(versions, ['1', '2']);
  assert.equal(controller.getSnapshot().status, 'email-complete');
});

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

test('the first submit after a tab switch checks once and uses only the new anonymous token', async () => {
  let reads = 0;
  const tokens: string[] = [];
  const controller = createAuthController({
    ...contextOnly(async () => ({ ...anonymous, csrf_token: 'token-' + ++reads })),
    async submitEmail(_action, token) { tokens.push(token); },
  }, () => 0);
  await controller.refresh();
  controller.invalidate();
  assert.equal(reads, 1);
  const first = controller.submitEmail(registration);
  assert.equal(formViewFor(controller.getSnapshot()), 'draft-only');
  await controller.submitEmail(registration);
  await first;
  assert.equal(reads, 2);
  assert.deepEqual(tokens, ['token-2']);
});

test('leaving again during the submit check cancels the action even after a manual refresh', async () => {
  let posts = 0;
  const controller = setup(async () => { posts++; });
  await controller.refresh();
  controller.invalidate();
  const pending = controller.submitEmail(registration);
  controller.invalidate();
  await pending;
  await controller.refresh();
  assert.equal(posts, 0);
});

test('leaving the form before dispatch prevents every email operation', async () => {
  for (const action of [
    registration, { kind: 'verify', token: 'test-token' }, { kind: 'resend', email: registration.email },
    { kind: 'request-reset', email: registration.email },
    { kind: 'reset', token: 'reset-token', newPassword: registration.password },
  ] as const) {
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

test('lost email request replies preserve only the draft during a manual recheck', async () => {
  for (const action of [
    registration, { kind: 'resend', email: registration.email }, { kind: 'request-reset', email: registration.email },
  ] as const) {
    for (const offline of [true, false]) {
      let posts = 0;
      const controller = setup(createAuthAdapter(async () => {
        posts++;
        if (offline) throw new TypeError('offline');
        return Response.json({ code: 'DB_UNAVAILABLE' }, { status: 503 });
      }).submitEmail);
      await controller.refresh();
      await controller.submitEmail(action);
      assert.equal(formViewFor(controller.getSnapshot()), 'draft-only');
      assert.ok(!JSON.stringify(controller.getSnapshot()).includes(registration.password));
      await controller.refresh();
      assert.equal(formViewFor(controller.getSnapshot()), 'editing');
      assert.equal(posts, 1);
    }
  }
});

test('a reset requires a fresh context, hides secrets and never logs in or repeats a pending write', async () => {
  const reset = { kind: 'reset', token: 'reset-token', newPassword: registration.password } as const;
  let posts = 0;
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const controller = setup(async () => { posts++; await pending; });
  await controller.refresh();
  controller.invalidate();
  await controller.submitEmail(reset);
  assert.equal(posts, 0);
  await controller.refresh();
  const first = controller.submitEmail(reset);
  await controller.submitEmail(reset);
  assert.deepEqual(controller.getSnapshot(), { status: 'submitting-email', action: 'reset' });
  finish();
  await first;
  assert.equal(posts, 1);
  assert.deepEqual(controller.getSnapshot(), { status: 'email-complete', action: 'reset', completedAt: 0 });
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
