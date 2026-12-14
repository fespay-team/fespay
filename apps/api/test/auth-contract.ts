import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

// Retain only synthetic test responses in memory. The validator reports paths, never secret values.
export function observeAuthContract(app: Hono, pathTemplate = (path: string) => path
  .replace(/(\/login-challenges\/)[^/]+\/complete$/, '$1{challenge_id}/complete')
  .replace(/(\/google\/flows\/)[^/]+$/, '$1{flow_id}')
  .replace(/(\/identities\/)[^/]+$/, '$1{identity_id}')) {
  const records: unknown[] = [];
  const observed = new Hono();
  observed.all('*', async (c) => {
    const r = await app.fetch(c.req.raw);
    const path = pathTemplate(new URL(c.req.url).pathname);
    records.push({
      path,
      method: c.req.method,
      status: r.status,
      body: r.status === 302 ? null : await r.clone().json(),
      headers: Object.fromEntries(
        [
          'cache-control',
          'x-fespay-contract-revision',
          'x-fespay-min-write-revision',
          'location',
        ].map((name) => [name, r.headers.get(name)]),
      ),
    });
    return r;
  });
  function validate() {
    const local = fileURLToPath(new URL('../../../.venv/bin/python', import.meta.url));
    const python = process.env.PYTHON ?? (existsSync(local) ? local : 'python3');
    const result = spawnSync(
      python,
      [fileURLToPath(new URL('./validate-responses.py', import.meta.url))],
      { input: JSON.stringify(records), encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  return { api: observed, validate };
}
