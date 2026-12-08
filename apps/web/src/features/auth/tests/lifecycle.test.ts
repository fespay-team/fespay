import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { AuthContext } from '../contracts';
import { createAuthController } from '../controller';
import { observeAuth } from '../useAuth';

const halfHour = 30 * 60 * 1000;

function openPage(
  t: TestContext,
  stage: 'AUTHENTICATED' | 'ANONYMOUS',
  visibilityState: DocumentVisibilityState = 'visible',
) {
  let elapsed = 0;
  let requests = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => elapsed);
  const adapter = { async getContext(): Promise<AuthContext> {
    requests++;
    const times = {
      checked_at: new Date(elapsed).toISOString(),
      expires_at: new Date(elapsed + halfHour).toISOString(),
      csrf_token: 'memory-only',
    };
    return stage === 'AUTHENTICATED'
      ? { ...times, authenticated: true, authentication_stage: stage }
      : { ...times, authenticated: false, authentication_stage: stage };
  } };
  const controller = createAuthController(adapter);
  const windowEvents = new EventTarget();
  const page = Object.assign(new EventTarget(), { visibilityState });
  t.after(observeAuth(controller, windowEvents, page));
  return {
    controller, windowEvents, page, requests: () => requests,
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
  await f.controller.refresh();
  assert.equal(f.requests(), 1);
  assert.equal(f.controller.getSnapshot().status, 'ready');
});

test('leaving an authenticated page open does not keep its server session alive', async t => {
  const f = openPage(t, 'AUTHENTICATED');
  await Promise.resolve(); // Allow the initial load to publish its context.
  f.advance(halfHour - 1);
  assert.equal(f.controller.getSnapshot().status, 'ready');
  f.advance(1);
  assert.deepEqual(f.controller.getSnapshot(), { status: 'stale' });
  f.advance(8 * 24 * 60 * 60 * 1000);
  assert.equal(f.requests(), 1, 'even after the seven-day idle limit there is no background GET');
  await f.controller.refresh();
  assert.equal(f.requests(), 2, 'only a deliberate recheck starts the next GET');
});

test('passive events discard an anonymous context without touching a possibly changed session cookie', async t => {
  const f = openPage(t, 'ANONYMOUS');
  await Promise.resolve();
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
  }
});
