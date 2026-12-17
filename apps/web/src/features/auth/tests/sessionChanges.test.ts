import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as settled } from 'node:timers/promises';
import { createAuthController } from '../controller';
import { observeSessionChanges } from '../sessionChanges';
import { observeAuth } from '../useAuth';
import { readVerificationLink, resetPasswordPath } from '../verificationLink';
import { testSession } from './sessionFixtures';

const origin = 'https://app.example.test';
type Timing = { name: string; responseStatus?: number };

function tab(t: TestContext) {
  const sent: unknown[] = [];
  let receive!: (value: unknown) => void;
  let emit!: (...resources: Timing[]) => void;
  let closed = false;
  let disconnected = false;
  const browser = {
    location: { origin },
    BroadcastChannel: class {
      onmessage?: (event: { data: unknown }) => void;
      constructor() { receive = data => this.onmessage?.({ data }); }
      postMessage(data: unknown) { sent.push(data); }
      close() { closed = true; }
    },
    PerformanceObserver: class {
      static supportedEntryTypes = ['resource'];
      constructor(callback: (list: { getEntriesByType(type: string): Timing[] }) => void) {
        emit = (...resources) => callback({ getEntriesByType: type => type === 'resource' ? resources : [] });
      }
      observe(options: PerformanceObserverInit) { assert.deepEqual(options, { entryTypes: ['resource'] }); }
      disconnect() { disconnected = true; }
    },
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  return {
    browser, sent, receive: (data: unknown) => receive(data),
    emit: (...entries: Timing[]) => emit(...entries),
    stopped: () => closed && disconnected,
  };
}

test('only local session writes notify peers, without identifiers or self-invalidation', t => {
  const page = tab(t);
  const stop = observeSessionChanges(() => assert.fail('sender should not be invalidated'));
  page.emit(
    { name: origin + '/v1/auth/context', responseStatus: 200 },
    { name: origin + '/v1/auth/session', responseStatus: 200 },
    { name: origin + '/v1/auth/email/verify', responseStatus: 200 },
    { name: 'https://other.example.test/v1/auth/email/login', responseStatus: 200 },
    { name: origin + '/v1/auth/email/login', responseStatus: 401 },
    { name: origin + '/v1/auth/sessions/revoke', responseStatus: 403 },
  );
  assert.deepEqual(page.sent, []);
  page.emit({ name: origin + '/v1/auth/email/login', responseStatus: 200 });
  page.emit({ name: origin + '/v1/auth/email/login', responseStatus: 202 });
  page.emit({ name: origin + '/v1/auth/sessions/revoke' }); // No responseStatus on older engines.
  page.emit({ name: origin + '/v1/auth/email/password-reset-requests', responseStatus: 202 });
  page.emit({ name: origin + '/v1/auth/email/password-reset', responseStatus: 409 });
  assert.deepEqual(page.sent, ['invalidate', 'invalidate', 'invalidate']);
  page.emit({ name: origin + '/v1/auth/email/password-reset', responseStatus: 200 });
  assert.deepEqual(page.sent, ['invalidate', 'invalidate', 'invalidate', 'invalidate']);
  stop?.();
  assert.equal(page.stopped(), true);
});

test('uncertain session writes also invalidate peers, but rejected requests do not', t => {
  const page = tab(t);
  const stop = observeSessionChanges(() => assert.fail('sender should not be invalidated'));
  for (const path of ['/email/login', '/email/password-reset', '/sessions/revoke']) {
    const name = origin + '/v1/auth' + path;
    const before = page.sent.length;
    for (const responseStatus of [400, 401, 403, 409, 429]) page.emit({ name, responseStatus });
    page.emit({ name: origin + '/v1/auth/email/password-reset-requests', responseStatus: 503 });
    assert.equal(page.sent.length, before);
    for (const responseStatus of [0, 204, 500, 502, 503, 504]) {
      const count = page.sent.length;
      page.emit({ name, responseStatus });
      assert.deepEqual(page.sent.slice(count), ['invalidate'], path + ' ' + responseStatus);
    }
  }
  stop?.();
});

test('uncertain writes notify peers even when the browser supplies no timing entry', async t => {
  const page = tab(t);
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as const });
  const times = { checked_at: new Date(0).toISOString(), expires_at: new Date(60_000).toISOString() };
  const unavailable = async () => { throw new TypeError('lost response'); };
  for (const action of ['logout', 'reset', 'login', 'request-reset'] as const) {
    const controller = createAuthController({
      async getContext() {
        const base = { ...times, csrf_token: 'test' };
        return action === 'logout'
          ? { ...base, authenticated: true, authentication_stage: 'AUTHENTICATED' }
          : { ...base, authenticated: false, authentication_stage: 'ANONYMOUS' };
      },
      async getMySession() { return testSession(0); },
      logout: unavailable, loginEmail: unavailable, submitEmail: unavailable,
    });
    const stop = observeAuth(controller, new EventTarget(), doc);
    await settled();
    const before = page.sent.length;
    const email = 'guest@example.test';
    if (action === 'logout') await controller.logout();
    if (action === 'login') await controller.login({ email, password: crypto.randomUUID() });
    if (action === 'reset') await controller.submitEmail({ kind: 'reset', token: crypto.randomUUID(), newPassword: crypto.randomUUID() });
    if (action === 'request-reset') await controller.submitEmail({ kind: 'request-reset', email });
    assert.equal(controller.getSnapshot().status, 'error');
    assert.deepEqual(page.sent.slice(before), action === 'request-reset' ? [] : ['invalidate'], action);
    stop();
  }
});

test('another tab can hide a visible identity but cannot trigger a session read or a reply', async t => {
  const page = tab(t);
  let reads = 0;
  const controller = createAuthController({
    async getContext() {
      reads++;
      return {
        authentication_stage: 'AUTHENTICATED', authenticated: true, csrf_token: 'test',
        checked_at: new Date(0).toISOString(), expires_at: new Date(60_000).toISOString(),
      };
    },
    async getMySession() { reads++; return testSession(0); },
  });
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as const });
  t.after(observeAuth(controller, new EventTarget(), doc));
  await settled();
  assert.equal(controller.getSnapshot().status, 'ready');
  page.receive({ detail: 'ignore' });
  assert.equal(controller.getSnapshot().status, 'ready');
  page.receive('invalidate');
  await settled();
  assert.deepEqual(controller.getSnapshot(), { status: 'stale' });
  assert.equal(reads, 2);
  assert.deepEqual(page.sent, []);
  await controller.refresh();
  assert.equal(controller.getSnapshot().status, 'ready');
  assert.equal(reads, 4);
});

test('another tab changing session hides an open or backgrounded password form without reading cookies', async t => {
  const page = tab(t);
  let reads = 0;
  const controller = createAuthController({
    async getContext() {
      reads++;
      return {
        authentication_stage: 'ANONYMOUS', authenticated: false, csrf_token: 'test',
        checked_at: new Date(0).toISOString(), expires_at: new Date(60_000).toISOString(),
      };
    },
    async getMySession() { return assert.fail('no private read'); },
  });
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as const });
  t.after(observeAuth(controller, new EventTarget(), doc));
  await settled();
  page.receive('invalidate');
  assert.deepEqual(controller.getSnapshot(), { status: 'stale' });
  await controller.refresh();
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(controller.getSnapshot(), { status: 'stale', checkingAnonymous: true });
  page.receive('invalidate');
  assert.deepEqual(controller.getSnapshot(), { status: 'stale' });
  assert.equal(reads, 2);
  assert.deepEqual(page.sent, []);
});

for (const path of ['/auth/verify-email', resetPasswordPath] as const) {
  test(path + ' drops the link on history or session changes, but keeps it on ordinary tab focus', async t => {
    const peer = tab(t);
    const events = new EventTarget();
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as const });
    let reads = 0;
    const controller = createAuthController({
      async getContext() {
        reads++;
        return {
          authentication_stage: 'ANONYMOUS', authenticated: false, csrf_token: 'test',
          checked_at: new Date(0).toISOString(), expires_at: new Date(60_000).toISOString(),
        };
      },
      async getMySession() { return assert.fail('no private read'); },
    });
    for (const leave of [
      () => peer.receive('invalidate'),
      () => events.dispatchEvent(new Event('pagehide')),
      () => events.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })),
    ]) {
      const link = readVerificationLink(new URL(path + '#token=fixture', origin), { replaceState() {} }, path);
      assert.ok(link);
      const stop = observeAuth(controller, events, doc, { clearLink: link.clear });
      await settled();
      const before = reads;
      events.dispatchEvent(new Event('focus'));
      doc.dispatchEvent(new Event('visibilitychange'));
      events.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
      assert.equal(link.read(), 'fixture');
      leave();
      assert.equal(link.read(), undefined);
      assert.equal(link.hadToken, true, 'a discarded link is not a malformed URL');
      assert.equal(reads, before);
      await controller.refresh();
      assert.equal(controller.getSnapshot().status, 'ready');
      assert.equal(link.read(), undefined);
      assert.equal(reads, before + 1);
      stop();
    }
  });
}

test('discarding a draft also clears hidden fields during an error or a pending request', async t => {
  const peer = tab(t);
  const events = new EventTarget();
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as const });
  let reads = 0, discards = 0;
  const controller = createAuthController({
    async getContext() {
      reads++;
      throw new TypeError('offline');
    },
    async getMySession() { return assert.fail('no private read'); },
  });
  const stop = observeAuth(controller, events, doc, { discardDraft: () => { discards++; } });
  t.after(stop);
  await settled();
  assert.equal(controller.getSnapshot().status, 'error');
  events.dispatchEvent(new Event('focus'));
  doc.dispatchEvent(new Event('visibilitychange'));
  events.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
  assert.equal(discards, 0);
  peer.receive('invalidate');
  assert.equal(discards, 1);
  assert.equal(controller.getSnapshot().status, 'error');

  const pending = controller.refresh();
  events.dispatchEvent(new Event('pagehide'));
  await pending;
  assert.equal(controller.getSnapshot().status, 'stale');
  assert.equal(discards, 2);
  events.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  assert.equal(discards, 3);
  assert.equal(reads, 2, 'discarding a draft must not refresh the session');
});

test('when channels are blocked, lifecycle handling can still run', t => {
  const { browser } = tab(t);
  Object.defineProperty(browser, 'BroadcastChannel', {
    value: class { constructor() { throw new DOMException('Blocked', 'SecurityError'); } },
  });
  assert.equal(observeSessionChanges(() => assert.fail()), undefined);
});

test('a tab without resource timing support can still receive invalidations', t => {
  const page = tab(t);
  Reflect.deleteProperty(page.browser.PerformanceObserver, 'supportedEntryTypes');
  let count = 0;
  const stop = observeSessionChanges(() => { count++; });
  page.receive('invalidate');
  assert.equal(count, 1);
  stop?.();
});
