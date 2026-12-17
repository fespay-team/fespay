import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EmailReceipt, ResendEmail, resendPath } from '../components/ResendEmail';

test('registration and resend show a neutral receipt and wait a full minute before offering resend', t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const receipt = () => renderToStaticMarkup(createElement(EmailReceipt, { completedAt: 1000 }));
  assert.match(receipt(), /60秒後に再送できます/);
  assert.match(receipt(), /role="status"[^>]*>確認が必要なアドレス/);
  assert.doesNotMatch(receipt(), /送信しました|登録が完了|登録されていません/);
  now += 59_999;
  assert.match(receipt(), /disabled[^>]*>1秒後/);
  assert.ok(!receipt().includes(resendPath));
  now++;
  assert.ok(receipt().includes(resendPath));
});

test('resend asks only for an email and cannot submit while rechecking', () => {
  const html = renderToStaticMarkup(createElement(ResendEmail, { view: 'checking', resend: () => {} }));
  assert.match(html, /<form[^>]*method="post"/i);
  assert.match(html, /type="email"/);
  assert.match(html, /type="submit" disabled/);
  assert.doesNotMatch(html, /password|displayName/);
});

test('resend and recovery pause navigation during a context check and restore it afterwards', () => {
  for (const reset of [false, true]) {
    const render = (view: 'editing' | 'checking') => renderToStaticMarkup(createElement(ResendEmail, {
      reset, view, resend: () => assert.fail('unexpected send'),
    }));
    const checking = render('checking');
    assert.match(checking, /type="submit" disabled/);
    assert.doesNotMatch(checking, /href="\/"/);
    assert.match(checking, /<button[^>]*type="button"[^>]*disabled[^>]*>ログイン画面へ<\/button>/);
    assert.match(render('editing'), /href="\/">ログイン画面へ<\/a>/);
  }
});

test('resend hides input during a request or a retryable failure', () => {
  assert.equal(renderToStaticMarkup(createElement(ResendEmail, { view: 'draft-only', resend: () => {} })), '');
});
