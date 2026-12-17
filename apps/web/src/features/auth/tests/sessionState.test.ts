import assert from 'node:assert/strict';
import test from 'node:test';
import { authIssue, AuthRequestError } from '../authIssues';
import { createAuthAdapter } from '../api';
import { createAuthController } from '../controller';
import type { AuthContext } from '../contracts';
import { testSession } from './sessionFixtures';

const checked = Date.parse('2026-12-07T00:00:00Z');
const common = {
  csrf_token: 'test-context',
  checked_at: new Date(checked).toISOString(),
  expires_at: new Date(checked + 30_000).toISOString(),
};
const anonymous: AuthContext = { ...common, authentication_stage: 'ANONYMOUS', authenticated: false };
const authenticated: AuthContext = { ...common, authentication_stage: 'AUTHENTICATED', authenticated: true };

test('a valid context with less than a millisecond left requests rechecking, not login or a private read', async () => {
  for (const expires of ['.123950Z', '.124100Z']) {
    const calls: string[] = [];
    const controller = createAuthController(createAuthAdapter(async path => {
      calls.push(String(path));
      return Response.json({
        ...authenticated,
        checked_at: '2026-12-10T10:10:20.123900Z',
        expires_at: '2026-12-10T10:10:20' + expires,
      });
    }), () => 0);
    await controller.refresh();
    assert.deepEqual(controller.getSnapshot(), { status: 'stale' });
    assert.deepEqual(calls, ['/v1/auth/context']);
  }
});

test('session lifetime is never rounded up past the server deadline', async () => {
  const controller = createAuthController({
    getContext: async () => authenticated,
    getMySession: async () => testSession(checked, {
      checkedAt: '2026-12-10T10:10:20.123900Z',
      idleExpiresAt: '2026-12-10T10:10:20.125100Z',
      absoluteExpiresAt: '2026-12-10T11:10:20Z',
    }),
  }, () => 0);
  await controller.refresh();
  const state = controller.getSnapshot();
  assert.ok(state.status === 'ready' && state.session);
  assert.equal(state.expiresAt, 1); // 1.2 ms of usable time, not 2 ms.
});

function defer() {
  let resolve!: () => void;
  const promise = new Promise<void>(finish => { resolve = finish; });
  return { promise, resolve };
}

test('a session read that finishes after a new anonymous context cannot republish private details', async () => {
  const started = defer(), finish = defer();
  let context: AuthContext = authenticated;
  let sessionRequests = 0;
  const controller = createAuthController({
    getContext: async () => context,
    async getMySession(signal) {
      sessionRequests++;
      started.resolve();
      await finish.promise;
      assert.equal(signal.aborted, true);
      return testSession(checked); // Simulate a transport that ignored abort.
    },
  });
  const first = controller.refresh();
  await started.promise;
  assert.equal(controller.getSnapshot().status, 'session-loading');
  context = anonymous;
  await controller.refresh();
  const next = controller.getSnapshot();
  assert.equal(next.status, 'ready');
  assert.equal('session' in next, false);
  finish.resolve();
  await first;
  assert.equal(controller.getSnapshot(), next);
  assert.equal(sessionRequests, 1);
});

test('rechecking drops the old session immediately; a 401 requires context validation again', async () => {
  let calls = 0;
  let hasCookie = true;
  const controller = createAuthController({
    getContext: async () => hasCookie ? authenticated : anonymous,
    async getMySession() {
      if (++calls === 1) return testSession(checked);
      hasCookie = false;
      throw new AuthRequestError(authIssue('unauthorized'));
    },
  });
  await controller.refresh();
  const first = controller.getSnapshot();
  assert.ok(first.status === 'ready' && first.session?.displayName === 'テスト参加者');
  const recheck = controller.refresh();
  assert.deepEqual(controller.getSnapshot(), { status: 'loading' });
  await recheck;
  assert.deepEqual(controller.getSnapshot(), { status: 'error', issue: authIssue('unauthorized'), hadActiveContext: true });
  await controller.refresh();
  const recovered = controller.getSnapshot();
  assert.ok(recovered.status === 'ready' && recovered.context.authentication_stage === 'ANONYMOUS');
  assert.ok(!recovered.session && recovered.loginRequired);
  assert.equal(calls, 2);
});

test('only a confirmed loss of sign-in prompts an anonymous visitor to log in again', async () => {
  let context: AuthContext = anonymous;
  const controller = createAuthController({
    getContext: async () => context,
    getMySession: async () => testSession(checked),
  });
  await controller.refresh();
  assert.equal('loginRequired' in controller.getSnapshot(), false);
  context = authenticated;
  await controller.refresh();
  controller.invalidate();
  assert.deepEqual(controller.getSnapshot(), { status: 'stale' });
  context = anonymous;
  await controller.refresh();
  const next = controller.getSnapshot();
  assert.ok(next.status === 'ready' && !next.session && next.loginRequired);
  assert.equal(next.context.authentication_stage, 'ANONYMOUS');
});

test('a body received after its session lifetime is exhausted is not displayed', async () => {
  let now = 100;
  const controller = createAuthController({
    getContext: async () => authenticated,
    async getMySession() {
      now += 600;
      return testSession(checked, {
        idleExpiresAt: new Date(checked + 500).toISOString(),
        absoluteExpiresAt: new Date(checked + 600).toISOString(),
      });
    },
  }, () => now);
  await controller.refresh();
  assert.deepEqual(controller.getSnapshot(), { status: 'stale' });
});

test('a 429 on session details blocks retries of the entire context/session pair', async () => {
  let now = 100, contexts = 0, sessions = 0;
  const cooldown = authIssue('rate_limited', 1_100);
  const controller = createAuthController({
    async getContext() { contexts++; return authenticated; },
    async getMySession() {
      if (++sessions === 1) throw new AuthRequestError(cooldown);
      return testSession(checked);
    },
  }, () => now);
  await controller.refresh();
  assert.deepEqual(controller.getSnapshot(), { status: 'error', issue: cooldown, hadActiveContext: true });
  now = 1_099;
  await controller.refresh();
  assert.deepEqual([contexts, sessions], [1, 1]);
  now++;
  await controller.refresh();
  assert.deepEqual([contexts, sessions], [2, 2]);
  assert.equal(controller.getSnapshot().status, 'ready');
});
