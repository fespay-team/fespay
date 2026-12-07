import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { Pool } from 'pg';
import { createAuth } from '../src/auth.js';
import { createSessionApi } from '../src/session-api.js';
import { createApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { deliverNextMail, smtpDelivery } from '../src/auth-mail-worker.js';
import { startDatabase } from './database.js';

const exec = promisify(execFile);
const mailImage =
  'mailhog/mailhog@sha256:8d76a3d4ffa32a3661311944007a415332c4bb855657f4f6c57996405c009bea';

test(
  'public account authentication with PostgreSQL and an isolated SMTP inbox',
  { timeout: 120000 },
  async (t) => {
    const db = await startDatabase();
    const pool = new Pool({ connectionString: db.appUrl });
    const inbox = 'fespay-auth-mail-' + randomUUID();
    try {
      await applyDevelopmentMigrations(db.adminUrl, db.appPassword, true);
      await exec('docker', [
        'run',
        '--detach',
        '--name',
        inbox,
        '-p',
        '127.0.0.1::8025',
        '-p',
        '127.0.0.1::1025',
        mailImage,
      ]);
      const port = async (n: string) =>
        (await exec('docker', ['port', inbox, n])).stdout.trim().split(':').at(-1);
      const inboxUrl = 'http://127.0.0.1:' + (await port('8025/tcp')) + '/api/v2/messages';
      const send = smtpDelivery(
        'smtp://127.0.0.1:' + (await port('1025/tcp')),
        'FesPay <test@fespay.invalid>',
      );
      const config = readConfig({
        DATABASE_URL: db.appUrl,
        BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
        APP_ORIGIN: 'https://fespay.test',
      });
      const auth = createAuth(config, pool);
      const api = createApp(async () => {}, createSessionApi(config, auth, pool));
      const context = await api.request('/v1/auth/context');
      const cookie = context.headers.getSetCookie()[0].split(';')[0];
      const headers = {
        origin: config.origin,
        cookie,
        'content-type': 'application/json',
        'X-CSRF-Token': (await context.json()).csrf_token,
        'X-FesPay-Client-Revision': '1',
      };
      const post = (path: string, body: unknown, h = headers) =>
        api.request('/v1/auth/' + path, { method: 'POST', headers: h, body: JSON.stringify(body) });
      const email = 'test@example.invalid';
      const password = randomBytes(24).toString('hex');
      const nextPassword = randomBytes(24).toString('hex');
      async function readToken() {
        assert.ok(await deliverNextMail(pool, config, send));
        const response = await fetch(inboxUrl);
        assert.ok(response.ok);
        const message = (await response.json()).items[0].Content;
        const raw =
          message.Headers['Content-Transfer-Encoding'][0] === 'base64'
            ? Buffer.from(message.Body, 'base64').toString()
            : message.Body.replace(/=\r?\n/g, '').replace(/=3D/g, '=');
        const url = new URL(raw.match(/https:\/\/fespay\.test\/\S+/)![0]);
        assert.equal(url.search, '');
        return new URLSearchParams(url.hash.slice(1)).get('token')!;
      }
      await t.test(
        'verification via SMTP is purpose-bound and single use, even concurrently',
        async () => {
          assert.equal(
            (
              await post('email/register', {
                email,
                password,
                display_name: 'Test',
                terms_version: '1',
                accepted: true,
              })
            ).status,
            202,
          );
          const token = await readToken();
          assert.equal(
            (await post('email/password-reset', { token, new_password: nextPassword })).status,
            401,
          );
          const statuses = await Promise.all([
            post('email/verify', { token }),
            post('email/verify', { token }),
          ]);
          assert.deepEqual(statuses.map((r) => r.status).sort(), [200, 409]);
          assert.ok(
            (await pool.query('SELECT email_verified_at FROM public.account_profiles')).rows[0]
              .email_verified_at,
          );
        },
      );
      await t.test(
        'reset request is uniform, throttled, and SMTP reset revokes all sessions',
        async () => {
          const previous = await post('email/login', { email, password });
          assert.equal(previous.status, 200);
          for (const addr of [email, email, 'unknown@example.invalid'])
            assert.equal(
              (await post('email/password-reset-requests', { email: addr })).status,
              202,
            );
          const token = await readToken();
          assert.equal(await deliverNextMail(pool, config, send), false);
          assert.equal(
            (await post('email/password-reset', { token, new_password: nextPassword })).status,
            200,
          );
          assert.equal(
            (await post('email/password-reset', { token, new_password: password })).status,
            409,
          );
          assert.equal((await pool.query('SELECT id FROM auth.session')).rowCount, 0);
          assert.equal((await post('email/login', { email, password: nextPassword })).status, 200);
        },
      );
      await t.test(
        'MFA enrollment, challenge resumption, replay prevention and recovery',
        async () => {
          const login = await post('email/login', { email, password: nextPassword });
          assert.equal(login.status, 200);
          const session = login.headers.getSetCookie()[0].split(';')[0];
          const ctx = await api.request('/v1/auth/context', { headers: { cookie: session } });
          const h = { ...headers, cookie: session, 'X-CSRF-Token': (await ctx.json()).csrf_token };
          const start = () => post('mfa/enrollments', { current_password: nextPassword }, h);
          assert.equal((await start()).status, 403);
          assert.equal(
            (await post('reauthentications/password', { password: nextPassword }, h)).status,
            200,
          );
          const enrollment = await start();
          assert.equal(enrollment.status, 200);
          const { enrollment_id, otpauth_uri } = await enrollment.json();
          const raw = new TextDecoder().decode(
            base32.decode(new URL(otpauth_uri).searchParams.get('secret')!),
          );
          const otp = createOTP(raw);
          const code = await otp.hotp(Math.floor(Date.now() / 30000));
          const confirmed = await post('mfa/enrollments/confirm', { enrollment_id, code }, h);
          assert.equal(confirmed.status, 200);
          const { codes } = await confirmed.json();
          assert.equal(new Set(codes).size, 10);
          assert.equal((await post('mfa/verifications/totp', { code }, h)).status, 401);
          const verify = (s: string) =>
            post('mfa/verifications/recovery-code', { recovery_code: s }, h);
          const twice = await Promise.all([verify(codes[0]), verify(codes[0])]);
          assert.deepEqual(twice.map((r) => r.status).sort(), [200, 401]);
          assert.equal((await verify(codes[1])).status, 200);
          const tryLogin = await post('email/login', { email, password: nextPassword });
          assert.equal(tryLogin.status, 202);
          assert.equal(tryLogin.headers.getSetCookie().length, 0);
          const resumed = await (
            await api.request('/v1/auth/context', { headers: { cookie } })
          ).json();
          assert.equal(resumed.authentication_stage, 'LOGIN_CHALLENGE');
          assert.equal(resumed.login_challenge.challenge_id, (await tryLogin.json()).challenge_id);
          const path = 'login-challenges/' + resumed.login_challenge.challenge_id + '/complete';
          const complete = () => post(path, { method: 'RECOVERY_CODE', recovery_code: codes[2] });
          assert.equal((await complete()).status, 200);
          assert.equal((await complete()).status, 404);
          for (let i = 0; i < 5; i++) assert.equal((await verify('wrong')).status, 401);
          const limited = await verify(codes[3]);
          assert.equal(limited.status, 429);
          assert.ok(Number(limited.headers.get('retry-after')) >= 895);
          await pool.query(
            "UPDATE auth.attempt_limits SET attempts='{}',expires_at=now() WHERE key LIKE 'factor:%'",
          );
          const replaced = await post(
            'mfa/recovery-codes',
            {
              current_password: nextPassword,
              proof: { method: 'RECOVERY_CODE', recovery_code: codes[3] },
            },
            h,
          );
          assert.equal(replaced.status, 200);
          assert.equal((await verify(codes[4])).status, 401);
          const fresh = (await replaced.json()).codes;
          const disabled = await api.request('/v1/auth/mfa', {
            method: 'DELETE',
            headers: h,
            body: JSON.stringify({
              current_password: nextPassword,
              proof: { method: 'RECOVERY_CODE', recovery_code: fresh[0] },
            }),
          });
          assert.equal(disabled.status, 200);
          assert.equal((await post('email/login', { email, password: nextPassword })).status, 200);
        },
      );
    } finally {
      await exec('docker', ['rm', '-f', inbox]).catch(() => {});
      await pool.end();
      await db.stop();
    }
  },
);
