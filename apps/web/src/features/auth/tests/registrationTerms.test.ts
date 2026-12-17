import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { fetchTerms, observeTermsConfirmation } from '../useRegistrationTerms';
import { termsBase } from '../termsPath';

function pageFor(version: string) {
  return `<article data-registration-terms="${version}"><p>第${version}版の本文</p></article>`;
}
function edition(version: string) {
  return { version, sha256: createHash('sha256').update(pageFor(version)).digest('hex') };
}
const html = pageFor('1');
const { sha256 } = edition('1');
const first = termsBase + '1';
const signal = new AbortController().signal;

test('registration reads the current page without cookies, redirects or cached consent', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, options: RequestInit) => {
    calls.push(path);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    if (calls.length === 1) return Response.json({ version: '1', sha256 });
    return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  });
  assert.deepEqual(await fetchTerms(first, undefined, signal), { version: '1', sha256, url: first, html });
  assert.deepEqual(calls, [termsBase + 'current.json', first]);
});

test('bad, mismatched and missing pages never pass the content check', async t => {
  const pages = [
    new Response('<div id="root"></div>', { headers: { 'Content-Type': 'text/html' } }),
    new Response(html, { headers: { 'Content-Type': 'text/plain' } }),
    new Response(html, { status: 404, headers: { 'Content-Type': 'text/html' } }),
  ];
  t.mock.method(globalThis, 'fetch', async (path: string) => path === first
    ? pages.shift() : Response.json({ version: '1', sha256 }));
  for (let i = 0; i < 3; i++) await assert.rejects(fetchTerms(first, undefined, signal));
  assert.equal(pages.length, 0);
});

test('a rejected or older version is not offered for consent, even after a retry', async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    requests.push(path);
    return Response.json({ version: '1', sha256 });
  });
  await assert.rejects(fetchTerms(first, '1', signal));
  await assert.rejects(fetchTerms(first, '2', signal));
  await assert.rejects(fetchTerms(termsBase + '2', undefined, signal));
  assert.deepEqual(requests, Array(3).fill(termsBase + 'current.json'));
});

test('retries cannot roll back a displayed edition or silently replace its text', async t => {
  const displayed = edition('2');
  const replies = [edition('1'), { version: '2', sha256: 'f'.repeat(64) }, displayed, edition('3')];
  const pages: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === termsBase + 'current.json') return Response.json(replies.shift());
    pages.push(path);
    return new Response(pageFor(path.slice(termsBase.length)), { headers: { 'Content-Type': 'text/html' } });
  });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(fetchTerms(first, undefined, signal, displayed));
  }
  assert.deepEqual(pages, []);
  assert.equal((await fetchTerms(first, undefined, signal, displayed)).version, '2');
  assert.equal((await fetchTerms(first, undefined, signal, displayed)).version, '3');
  assert.deepEqual(pages, [termsBase + '2', termsBase + '3']);
});

test('focus, tab changes and reconnection each cancel confirmation once', () => {
  const page = new EventTarget();
  const events = new EventTarget();
  for (const [source, event] of [[events, 'focus'], [events, 'online'], [events, 'pagehide'], [page, 'visibilitychange']] as const) {
    const pending = new AbortController();
    let cancellations = 0;
    observeTermsConfirmation(() => {
      cancellations++;
      pending.abort();
    }, pending.signal, page, events);
    source.dispatchEvent(new Event(event));
    assert.ok(pending.signal.aborted, event);
    events.dispatchEvent(new Event('online'));
    assert.equal(cancellations, 1);
  }
  const complete = new AbortController();
  observeTermsConfirmation(() => assert.fail('late cancellation'), complete.signal, page, events);
  complete.abort();
  events.dispatchEvent(new Event('focus'));
  events.dispatchEvent(new Event('online'));
});

test('invalid versions cannot select a page outside the terms path', async t => {
  const versions = [null, 1, '0', '01', '../1', '3?redirect', 'https://other.invalid'];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: versions.shift(), sha256 }));
  for (let i = versions.length; i > 0; i--) await assert.rejects(fetchTerms(first, undefined, signal));
});
