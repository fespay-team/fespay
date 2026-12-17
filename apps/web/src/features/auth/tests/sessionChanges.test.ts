import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as settled } from 'node:timers/promises';
import { createAuthController } from '../controller';
import { observeSessionChanges } from '../sessionChanges';
import { observeAuth } from '../useAuth';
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
  assert.deepEqual(page.sent, ['invalidate', 'invalidate', 'invalidate']);
  stop?.();
  assert.equal(page.stopped(), true);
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
