import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as afterRequests } from 'node:timers/promises';
import type { AuthAdapter, AuthContext } from '../contracts';
import { createAuthController } from '../controller';
import { observeAuth } from '../useAuth';
import { testSession } from './sessionFixtures';

const halfHour = 30 * 60 * 1000;

function openPage(
  t: TestContext,
  stage: 'AUTHENTICATED' | 'ANONYMOUS',
  visibilityState: DocumentVisibilityState = 'visible',
  readSession?: AuthAdapter['getMySession'],
) {
  let elapsed = 0;
  let requests = 0;
  let sessionRequests = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => elapsed);
  const adapter = {
    async getContext(): Promise<AuthContext> {
      requests++;
      const times = {
        checked_at: new Date(elapsed).toISOString(),
        expires_at: new Date(elapsed + halfHour).toISOString(),
        csrf_token: 'memory-only',
      };
      return stage === 'AUTHENTICATED'
        ? { ...times, authenticated: true, authentication_stage: stage }
        : { ...times, authenticated: false, authentication_stage: stage };
    },
    async getMySession(signal: AbortSignal) {
      sessionRequests++;
      return readSession ? readSession(signal) : testSession(elapsed);
    },
  };
  const controller = createAuthController(adapter);
  const windowEvents = new EventTarget();
  const page = Object.assign(new EventTarget(), { visibilityState });
  t.after(observeAuth(controller, windowEvents, page));
  return {
    controller, windowEvents, page, requests: () => requests, sessionRequests: () => sessionRequests,
    advance(ms: number) { elapsed += ms; t.mock.timers.tick(ms); },
  };
}

test('restoring a hidden authenticated tab waits for a user recheck', async t => {
  const f = openPage(t, 'AUTHENTICATED', 'hidden');
  assert.equal(f.requests(), 0);
  f.page.visibilityState = 'visible';
  f.page.dispatchEvent(new Event('visibilitychange'));
  f.windowEvents.dispatchEvent(new Event('focus'));
  assert.deepEqual(f.controller.getSnapshot(), { status: 'stale' });
  assert.equal(f.requests(), 0);
  assert.equal(f.sessionRequests(), 0);
  await f.controller.refresh();
  assert.equal(f.requests(), 1);
  assert.equal(f.sessionRequests(), 1);
  assert.equal(f.controller.getSnapshot().status, 'ready');
});

test('leaving an authenticated page open does not keep its server session alive', async t => {
  const f = openPage(t, 'AUTHENTICATED');
  await afterRequests();
  f.advance(halfHour - 1);
  assert.equal(f.controller.getSnapshot().status, 'ready');
  f.advance(1);
  assert.deepEqual(f.controller.getSnapshot(), { status: 'stale' });
  f.advance(8 * 24 * 60 * 60 * 1000);
  assert.equal(f.requests(), 1, 'even after the seven-day idle limit there is no background GET');
  assert.equal(f.sessionRequests(), 1, 'the detail endpoint never keeps a session alive either');
  await f.controller.refresh();
  assert.equal(f.requests(), 2, 'only a deliberate recheck starts the next GET');
  assert.equal(f.sessionRequests(), 2);
});

test('passive events discard an anonymous context without touching a possibly changed session cookie', async t => {
  const f = openPage(t, 'ANONYMOUS');
  await afterRequests();
  for (const event of ['focus', 'online', 'visibilitychange']) {
    const before = f.requests();
    if (event === 'visibilitychange') {
      f.page.visibilityState = 'hidden';
      f.page.dispatchEvent(new Event(event));
      f.page.visibilityState = 'visible';
      f.page.dispatchEvent(new Event(event));
    } else {
      f.windowEvents.dispatchEvent(new Event(event));
    }
    assert.deepEqual(f.controller.getSnapshot(), { status: 'stale', checkingAnonymous: true });
    assert.equal(f.requests(), before);
    await f.controller.refresh();
    assert.equal(f.sessionRequests(), 0);
  }
});

test('history navigation hides an anonymous form even after visibility already went stale', async t => {
  const f = openPage(t, 'ANONYMOUS');
  await afterRequests();
  f.page.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(f.controller.getSnapshot(), { status: 'stale', checkingAnonymous: true });
  f.windowEvents.dispatchEvent(new Event('pagehide'));
  assert.deepEqual(f.controller.getSnapshot(), { status: 'stale' });
  f.windowEvents.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  assert.deepEqual(f.controller.getSnapshot(), { status: 'stale' });
  assert.equal(f.requests(), 1);

  await f.controller.refresh();
  f.windowEvents.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  assert.deepEqual(f.controller.getSnapshot(), { status: 'stale' });
  assert.equal(f.requests(), 2);
});

test('context expiry aborts an in-flight session read without another GET', async t => {
  let signal: AbortSignal | undefined;
  let finish!: () => void;
  const f = openPage(t, 'AUTHENTICATED', 'visible', async incoming => {
    signal = incoming;
    await new Promise<void>(resolve => { finish = resolve; });
    return testSession(0);
  });
  await afterRequests();
  assert.equal(f.controller.getSnapshot().status, 'session-loading');
  f.advance(halfHour);
  assert.equal(signal?.aborted, true);
  finish();
  await afterRequests();
  assert.deepEqual(f.controller.getSnapshot(), { status: 'stale' });
  assert.equal(f.sessionRequests(), 1);
});

test('a context response overtaken by a window focus cannot start a private session read', async t => {
  let delayed!: (context: AuthContext) => void;
  let sessionRequests = 0;
  const controller = createAuthController({
    getContext: () => new Promise(resolve => { delayed = resolve; }),
    async getMySession() { sessionRequests++; return testSession(0); },
  });
  const events = new EventTarget();
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' as const });
  t.after(observeAuth(controller, events, page));

  events.dispatchEvent(new Event('focus'));
  delayed({
    authentication_stage: 'AUTHENTICATED', authenticated: true, csrf_token: 'old-context',
    checked_at: new Date(0).toISOString(), expires_at: new Date(halfHour).toISOString(),
  });
  await afterRequests();
  assert.deepEqual(controller.getSnapshot(), { status: 'stale' });
  assert.equal(sessionRequests, 0);
});

test('history navigation drops personal data, with no GET on cached-page restore', async t => {
  const f = openPage(t, 'AUTHENTICATED');
  await afterRequests();
  const show = (persisted: boolean) =>
    f.windowEvents.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));

  show(false); // First page load is not a previous document being restored.
  assert.equal(f.controller.getSnapshot().status, 'ready');
  f.windowEvents.dispatchEvent(new Event('pagehide'));
  assert.deepEqual(f.controller.getSnapshot(), { status: 'stale' });
  show(true);
  assert.deepEqual([f.requests(), f.sessionRequests()], [1, 1]);

  await f.controller.refresh();
  show(true); // No earlier visibility notification is needed for this safeguard.
  assert.deepEqual(f.controller.getSnapshot(), { status: 'stale' });
  assert.deepEqual([f.requests(), f.sessionRequests()], [2, 2]);
});

test('a session expiring before the context drops account data without polling', async t => {
  const f = openPage(t, 'AUTHENTICATED', 'visible', async () => testSession(0, {
    idleExpiresAt: new Date(1_000).toISOString(),
  }));
  await afterRequests();
  assert.equal(f.controller.getSnapshot().status, 'ready');
  f.advance(1000);
  assert.deepEqual(f.controller.getSnapshot(), { status: 'stale' });
  assert.equal(f.requests(), 1);
  assert.equal(f.sessionRequests(), 1);
});
