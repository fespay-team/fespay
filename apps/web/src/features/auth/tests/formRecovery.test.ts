import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AccountForms } from '../AccountForms';
import { authIssue, AuthRequestError } from '../authIssues';
import type { AuthContext } from '../contracts';
import { createAuthController } from '../controller';
import { editHandlers, formViewFor, isSubmitKey } from '../formRecovery';
import { contextOnly, testSession } from './sessionFixtures';

const context = {
  csrf_token: 'dummy',
  checked_at: '2026-12-07T00:00:00Z',
  expires_at: '2026-12-07T00:30:00Z',
} as const;

test('a 503 suspends the form; even a pending retry must not show the draft until anonymous is confirmed', async () => {
  const anonymous: AuthContext = { ...context, authentication_stage: 'ANONYMOUS', authenticated: false };
  let fail = false;
  const controller = createAuthController(contextOnly(async () => {
    if (fail) throw new AuthRequestError(authIssue('unavailable'));
    return anonymous;
  }));
  const view = () => formViewFor(controller.getSnapshot());

  await controller.refresh();
  assert.equal(view(), 'editing');
  controller.invalidate();
  assert.equal(view(), 'editing');
  fail = true;
  const recheck = controller.refresh();
  assert.equal(view(), 'checking');
  await recheck;
  assert.equal(view(), 'draft-only');
  assert.equal(renderToStaticMarkup(createElement(AccountForms, { view: 'draft-only' })), '');
  fail = false;
  const retry = controller.refresh();
  assert.equal(view(), 'draft-only');
  await retry;
  assert.equal(view(), 'editing');
});

test('a credential failure or a different authentication stage discards the entire draft', () => {
  for (const kind of ['unauthorized', 'forbidden', 'invalid_response', 'challenge_expired'] as const) {
    assert.equal(formViewFor({ status: 'error', issue: authIssue(kind) }), 'discard');
  }
  const authenticated: AuthContext = { ...context, authentication_stage: 'AUTHENTICATED', authenticated: true };
  const challenge: AuthContext = {
    ...context, authentication_stage: 'LOGIN_CHALLENGE', authenticated: false,
    login_challenge: { challenge_id: '00000000-0000-4000-8000-000000000001', methods: ['TOTP'], expires_at: context.expires_at },
  };
  assert.equal(formViewFor({ status: 'session-loading', expiresAt: 100 }), 'discard');
  assert.equal(formViewFor({ status: 'ready', context: authenticated, session: testSession(0), expiresAt: 100 }), 'discard');
  assert.equal(formViewFor({ status: 'ready', context: challenge, expiresAt: 100 }), 'discard');
});

test('returning from the terms tab keeps form actions available until a check starts', () => {
  const view = formViewFor({ status: 'stale', checkingAnonymous: true });
  assert.equal(view, 'editing');
  const html = renderToStaticMarkup(createElement(AccountForms, { view, onLogin: async () => {} }));
  assert.doesNotMatch(html, /<button[^>]*disabled/);
  assert.equal(formViewFor({ status: 'stale' }), 'draft-only');
});

test('background verification leaves editing fields enabled and blocks submission and mode changes', () => {
  const html = renderToStaticMarkup(createElement(AccountForms, { view: 'checking' }));
  assert.doesNotMatch(html, /<(?:fieldset|input)\b[^>]*\bdisabled/);
  assert.match(html, /<button[^>]*type="submit"[^>]*disabled/);
  assert.match(html, /<button[^>]*disabled[^>]*>新規登録<\/button>/);
});

test('only a submit Enter is blocked during recheck, not Enter accepting an IME candidate', () => {
  const enter = { key: 'Enter', isComposing: false, keyCode: 13 };
  assert.equal(isSubmitKey(enter), true);
  assert.equal(isSubmitKey({ ...enter, isComposing: true }), false);
  assert.equal(isSubmitKey({ ...enter, keyCode: 229 }), false);
  assert.equal(isSubmitKey({ ...enter, key: 'Tab', keyCode: 9 }), false);
});

function mockInput(t: TestContext) {
  // Node has no DOM. Use a scoped input stand-in for the same target check as the form.
  class Input extends EventTarget { type = 'text'; }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'HTMLInputElement');
  Object.defineProperty(globalThis, 'HTMLInputElement', { configurable: true, value: Input });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'HTMLInputElement', original);
    else Reflect.deleteProperty(globalThis, 'HTMLInputElement');
  });
  return new Input();
}

test('returning from terms rechecks consent after the click, without moving the checkbox on pointer down', t => {
  const target = mockInput(t);
  const recheck = t.mock.fn(async () => {});
  const handlers = editHandlers({ view: 'editing', recheck });

  target.type = 'checkbox';
  handlers.onPointerDownCapture({ target });
  assert.equal(recheck.mock.callCount(), 0);
  handlers.onInputCapture({ target });
  assert.equal(recheck.mock.callCount(), 1);

  target.type = 'email';
  handlers.onPointerDownCapture({ target });
  assert.equal(recheck.mock.callCount(), 2);
});

test('keyboard navigation after returning to a form leaves focus and submission alone until an edit', t => {
  const target = mockInput(t);
  const recheck = t.mock.fn(async () => {});
  const preventDefault = t.mock.fn();
  const handlers = editHandlers({ view: 'editing', recheck });

  for (const key of ['Tab', 'Shift', 'Control', 'Alt', 'Meta', 'ArrowLeft', 'ArrowRight', 'Home', 'End']) {
    handlers.onKeyDownCapture({ target, nativeEvent: { key, keyCode: 0, isComposing: false }, preventDefault });
  }
  assert.equal(recheck.mock.callCount(), 0);
  assert.equal(preventDefault.mock.callCount(), 0);
  handlers.onInputCapture({ target });
  assert.equal(recheck.mock.callCount(), 1);
});

test('submit Enter leaves the recheck to the form, but is blocked during an active check', t => {
  const recheck = t.mock.fn(async () => {});
  const target = mockInput(t);
  const enter = { key: 'Enter', isComposing: false, keyCode: 13 };
  function press(view: 'editing' | 'checking', nativeEvent = enter) {
    const preventDefault = t.mock.fn();
    const handlers = editHandlers({ view, recheck });
    handlers.onKeyDownCapture({ target, nativeEvent, preventDefault });
    return preventDefault.mock.callCount();
  }

  assert.equal(press('editing'), 0);
  assert.equal(press('checking'), 1);
  assert.equal(recheck.mock.callCount(), 0);

  assert.equal(press('editing', { ...enter, isComposing: true }), 0);
  assert.equal(recheck.mock.callCount(), 1);
  assert.equal(press('editing', { ...enter, keyCode: 229 }), 0);
  assert.equal(recheck.mock.callCount(), 2);
});
