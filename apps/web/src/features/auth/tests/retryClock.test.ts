import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createAuthAdapter } from '../api';
import { RetryNotice } from '../components/RetryNotice';
import { createAuthController } from '../controller';
import { authResponseIssue } from '../authIssues';

test('an unrepresentable Retry-After stays blocked without showing an invalid countdown', () => {
  const issue = authResponseIssue('context', 429, '9'.repeat(400));
  assert.equal(issue.retryAt, Infinity);
  const html = renderToStaticMarkup(createElement(RetryNotice, { issue, retry: async () => {} }));
  assert.match(html, /disabled/);
  assert.doesNotMatch(html, /Infinity|NaN/);
});

test('Retry-After countdown and GET guard share elapsed time even when the wall clock jumps', async t => {
  let wall = Date.now();
  let elapsed = 300;
  let requests = 0;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => elapsed);
  const controller = createAuthController(createAuthAdapter(async () => {
    requests++;
    return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
  }));
  await controller.refresh();
  const state = controller.getSnapshot();
  if (state.status !== 'error') assert.fail('Expected a 429');
  const notice = () => renderToStaticMarkup(createElement(RetryNotice, { issue: state.issue, retry: controller.refresh }));
  assert.match(notice(), /120秒後/);

  elapsed += 1000;
  wall += 180_000;
  controller.invalidate(); // Leaving and returning to the tab must not reset the wait.
  await controller.refresh();
  assert.match(notice(), /119秒後/);
  assert.equal(requests, 1);
  elapsed += 118_999;
  wall -= 360_000;
  await controller.refresh();
  assert.match(notice(), /1秒後/);
  assert.equal(requests, 1);
  elapsed++;
  assert.doesNotMatch(notice(), /disabled|秒後/);
  await controller.refresh();
  assert.equal(requests, 2);
});
