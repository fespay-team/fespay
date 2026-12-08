import { observeAuthContract } from './auth-contract.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { Pool } from 'pg';
import { googleExchange } from '../src/google.js';
import { createAuth } from '../src/auth.js';
import { createSessionApi } from '../src/session-api.js';
import { createApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { startDatabase } from './database.js';

test('Google OIDC adapter with a signed local provider and PostgreSQL', async (t) => {
  const db = await startDatabase();
  const pool = new Pool({ connectionString: db.appUrl });
  try {
    await applyDevelopmentMigrations(db.adminUrl, db.appPassword, true);
    const config = readConfig({
      DATABASE_URL: db.appUrl,
      APP_ORIGIN: 'https://fespay.test',
      BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
      GOOGLE_CLIENT_ID: 'test-client',
      GOOGLE_CLIENT_SECRET: 'test-only',
    });
    const key = await generateKeyPair('RS256');
    const foreignKey = await generateKeyPair('RS256');
    const keys = createLocalJWKSet({
      keys: [{ ...(await exportJWK(key.publicKey)), kid: 'test' }],
    });
    const authorizations = new Map<string, URLSearchParams>();
    let sub = 'sub-account',
      email = 'one@example.invalid',
      tokenFault = '';
    const exchange = googleExchange(
      config,
      async (url, init) => {
        assert.equal(url, 'https://oauth2.googleapis.com/token');
        const form = init?.body as URLSearchParams;
        const params = authorizations.get(form.get('code')!)!;
        assert.equal(form.get('redirect_uri'), params.get('redirect_uri'));
        assert.equal(
          createHash('sha256').update(form.get('code_verifier')!).digest('base64url'),
          params.get('code_challenge'),
        );
        const token = await new SignJWT({
          email,
          email_verified: true,
          nonce: tokenFault === 'nonce' ? 'invalid' : params.get('nonce'),
          name: '利用者',
          auth_time: Math.floor(Date.now() / 1000),
        })
          .setProtectedHeader({ alg: 'RS256', kid: 'test' })
          .setSubject(sub)
          .setIssuer('https://accounts.google.com')
          .setAudience(tokenFault === 'audience' ? 'different-client' : 'test-client')
          .setIssuedAt()
          .setExpirationTime(tokenFault === 'expiry' ? Math.floor(Date.now() / 1000) - 10 : '5m')
          .sign(tokenFault === 'signature' ? foreignKey.privateKey : key.privateKey);
        return Response.json({ id_token: token });
      },
      keys,
    );
    const { api, validate } = observeAuthContract(
      createApp(async () => {}, createSessionApi(config, createAuth(config, pool), pool, exchange)),
    );
    async function h(cookie = '') {
      const res = await api.request('/v1/auth/context', { headers: { cookie } });
      return {
        cookie: cookie || res.headers.getSetCookie()[0].split(';')[0],
        origin: config.origin,
        'content-type': 'application/json',
        'X-CSRF-Token': (await res.json()).csrf_token,
        'X-FesPay-Client-Revision': '1',
      };
    }
    type H = Awaited<ReturnType<typeof h>>;
    const call = (path: string, body: unknown, headers: H, method = 'POST') =>
      api.request('/v1/auth/' + path, { method, headers, body: JSON.stringify(body) });
    async function start(intent: string, headers: H) {
      const res = await call(
        'google/start',
        { intent, return_path: '/account/identities' },
        headers,
      );
      assert.equal(res.status, 200);
      const flow = await res.json(),
        params = new URL(flow.authorization_url).searchParams,
        code = randomUUID();
      authorizations.set(code, params);
      return {
        id: flow.flow_id,
        path:
          '/v1/auth/google/callback?' +
          new URLSearchParams({ state: params.get('state')!, code, scope: 'openid' }).toString(),
      };
    }
    const cb = (path: string, headers: H) => api.request(path, { headers });
    let anon = await h();
    const other = await h();
    assert.equal(
      (await call('google/start', { intent: 'LOGIN', return_path: '//untrusted.invalid' }, anon))
        .status,
      422,
    );
    const login = await start('LOGIN', anon);
    assert.equal((await cb(login.path, other)).status, 404);
    assert.equal((await cb(login.path + '&code=twice', anon)).status, 422);
    const logged = await cb(login.path, anon);
    assert.equal(logged.status, 302);
    assert.equal(logged.headers.get('location'), '/account/identities');
    assert.equal((await cb(login.path, anon)).status, 404);
    anon = await h();
    const actor = await h(logged.headers.getSetCookie()[0].split(';')[0]);
    const session = await (await api.request('/v1/auth/session', { headers: actor })).json();
    assert.equal(session.business_mfa_expires_at, null);
    const again = await cb((await start('LOGIN', other)).path, other);
    const second = await h(again.headers.getSetCookie()[0].split(';')[0]);
    await t.test(
      'signed identity and nonce are required; email equality cannot merge accounts',
      async () => {
        for (const fault of ['nonce', 'signature', 'audience', 'expiry']) {
          tokenFault = fault;
          const refused = await start('LOGIN', anon);
          const response = await cb(refused.path, anon);
          assert.equal(response.status, 401, fault);
          assert.equal(response.headers.getSetCookie().length, 0);
          assert.equal((await cb(refused.path, anon)).status, 404);
        }
        tokenFault = '';
        sub = 'different';
        assert.equal((await cb((await start('LOGIN', anon)).path, anon)).status, 401);
        sub = 'sub-account';
        assert.equal(
          (await pool.query('SELECT count(*)::int AS n FROM public.accounts')).rows[0].n,
          1,
        );
      },
    );
    await t.test(
      'same-session single-use reauthentication permits Google-only TOTP and password addition',
      async () => {
        const reauth = await start('REAUTHENTICATE', actor);
        assert.equal((await cb(reauth.path, actor)).status, 302);
        const path = 'google/flows/' + reauth.id;
        assert.equal((await api.request('/v1/auth/' + path, { headers: second })).status, 404);
        assert.equal((await api.request('/v1/auth/' + path, { headers: actor })).status, 200);
        const prove = () =>
          call('reauthentications/google', { verified_flow_id: reauth.id }, actor);
        assert.deepEqual(
          (await Promise.all([prove(), prove()])).map((r) => r.status).sort(),
          [200, 404],
        );
        assert.equal((await call('mfa/enrollments', {}, actor)).status, 200);
        const password = randomBytes(22).toString('hex');
        assert.equal(
          (
            await call(
              'identities',
              { provider: 'EMAIL_PASSWORD', confirmed: true, new_password: password },
              actor,
            )
          ).status,
          200,
        );
        const login = await call('email/login', { email, password }, anon);
        assert.equal(login.status, 200);
        const list = await (await api.request('/v1/auth/identities', { headers: actor })).json();
        const old = list.items.find((x: { provider: string }) => x.provider === 'GOOGLE');
        assert.equal(
          (await call('identities/' + old.identity_id, { reason: '変更' }, actor, 'DELETE')).status,
          200,
        );
        assert.equal((await call('reauthentications/password', { password }, actor)).status, 200);
        const remaining = list.items.find(
          (x: { provider: string }) => x.provider === 'EMAIL_PASSWORD',
        );
        assert.equal(
          (await call('identities/' + remaining.identity_id, { reason: '変更' }, actor, 'DELETE'))
            .status,
          409,
        );
        const link = await start('LINK', actor);
        sub = 'explicit-link';
        email = 'other@example.invalid';
        assert.equal((await cb(link.path, actor)).status, 302);
        const approve = () =>
          call(
            'identities',
            { provider: 'GOOGLE', confirmed: true, verified_flow_id: link.id },
            actor,
          );
        assert.equal((await approve()).status, 200);
        anon = await h();
        const relogin = await cb((await start('LOGIN', anon)).path, anon);
        const linked = await h(relogin.headers.getSetCookie()[0].split(';')[0]);
        assert.equal(
          (await (await api.request('/v1/auth/session', { headers: linked })).json()).account
            .account_id,
          session.account.account_id,
        );
      },
    );
    t.diagnostic(validate());
  } finally {
    await pool.end();
    await db.stop();
  }
});
