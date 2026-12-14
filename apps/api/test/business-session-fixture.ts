import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { createApp } from '../src/app.js';
import { createAuth } from '../src/auth.js';
import { SESSION_COOKIE } from '../src/auth-tokens.js';
import { readConfig } from '../src/config.js';
import { createSessionApi } from '../src/session-api.js';

export function createBusinessSessionFixture(owner: Pool, pool: Pool, appUrl: string) {
  const config = readConfig({
    DATABASE_URL: appUrl,
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    APP_ORIGIN: 'https://fespay.test',
  });
  const delivered = new Map<string, string>();
  const auth = createAuth(config, pool, async mail => { delivered.set(mail.email, mail.url); });
  const app = createApp(async () => {}, createSessionApi(config, auth, pool));

  async function login(name: string) {
    const email = `${name}@example.test`;
    const password = randomBytes(24).toString('hex');
    const internal = (path: string, body: object) => auth.handler(new Request(config.origin + '/api/auth/' + path, {
      method: 'POST',
      headers: { origin: config.origin, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }));
    assert.equal((await internal('sign-up/email', { name, email, password })).status, 200);
    assert.ok((await auth.handler(new Request(delivered.get(email)!))).status < 400);
    const signedIn = await internal('sign-in/email', { email, password });
    assert.equal(signedIn.status, 200);
    const cookie = signedIn.headers.getSetCookie().find(value => value.startsWith(SESSION_COOKIE + '='))!.split(';')[0];
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    assert.ok(session);
    const id = randomUUID();
    await owner.query('INSERT INTO public.accounts(id,auth_user_ref) VALUES($1,$2)', [id, session.user.id]);
    await owner.query(
      'INSERT INTO public.account_profiles(id,account_id,email,display_name,email_verified_at) VALUES(gen_random_uuid(),$1,$2,$3,now())',
      [id, email, name],
    );
    const response = await app.request('/v1/auth/context', { headers: { cookie } });
    assert.equal(response.status, 200);
    return { id, cookie, csrf: String((await response.json()).csrf_token) };
  }

  return { app, login, config };
}
