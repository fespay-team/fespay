import { observeAuthContract } from './auth-contract.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { mailToken } from '../src/email-actions.js';
import { keyed } from '../src/auth-db.js';
import { purgeNextProfile } from '../src/account-deletion.js';
import { exportDeletionJournal, replayDeletionJournal } from '../src/deletion-restore.js';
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
      const { api, validate } = observeAuthContract(
        createApp(async () => {}, createSessionApi(config, auth, pool)),
      );
      async function preauthHeaders() {
        const context = await api.request('/v1/auth/context');
        return {
          origin: config.origin,
          cookie: context.headers.getSetCookie()[0].split(';')[0],
          'content-type': 'application/json',
          'X-CSRF-Token': (await context.json()).csrf_token,
          'X-FesPay-Client-Revision': '1',
        };
      }
      const headers = await preauthHeaders();
      let cookie = headers.cookie;
      const post = async (path: string, body: unknown, h?: typeof headers) => {
        if (!h) {
          const ctx = await api.request('/v1/auth/context', { headers: { cookie } });
          cookie = ctx.headers.getSetCookie()[0]?.split(';')[0] ?? cookie;
          headers.cookie = cookie;
          headers['X-CSRF-Token'] = (await ctx.json()).csrf_token;
        }
        return api.request('/v1/auth/' + path, {
          method: 'POST',
          headers: h ?? headers,
          body: JSON.stringify(body),
        });
      };
      let email = 'test@example.invalid';
      const password = randomBytes(24).toString('hex');
      let nextPassword = randomBytes(24).toString('hex');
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
      await t.test('login failures accumulate across contexts for the same identifier only', async () => {
        const address = 'limit-check@example.invalid';
        const aggregate = keyed(config.secret, 'login-identifier', address);
        await pool.query(
          `INSERT INTO auth.attempt_limits(key, attempts, expires_at)
           VALUES ($1, array_fill(now(), ARRAY[9]), now() + interval '10 minutes')`,
          [aggregate],
        );
        assert.equal((await post('email/login', { email: address, password })).status, 401);
        const otherContext = await preauthHeaders();
        const blocked = await post('email/login', { email: address.toUpperCase(), password }, otherContext);
        assert.equal(blocked.status, 429);
        const seconds = Number(blocked.headers.get('Retry-After'));
        assert.ok(seconds > 0 && seconds <= 900);
        assert.equal((await post('email/login', { email, password }, otherContext)).status, 200);
        const remaining = await pool.query('SELECT key FROM auth.attempt_limits WHERE key=$1', [
          keyed(config.secret, 'login-identifier', email),
        ]);
        assert.equal(remaining.rowCount, 0);
      });
      await t.test(
        'concurrent logins from distinct contexts both succeed after a failed attempt',
        async () => {
          const failed = await post('email/login', { email, password: nextPassword });
          assert.equal(failed.status, 401);
          const devices = await Promise.all([preauthHeaders(), preauthHeaders()]);
          const logins = await Promise.all(
            devices.map((h) => post('email/login', { email, password }, h)),
          );
          assert.deepEqual(logins.map((r) => r.status), [200, 200]);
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
      await t.test('concurrent logins retire their preauth cookie once', async () => {
        const frozen = await preauthHeaders();
        const login = () => post('email/login', { email, password: nextPassword }, frozen);
        const both = await Promise.all([login(), login()]);
        assert.deepEqual(both.map((r) => r.status).sort(), [200, 403]);
        assert.equal((await login()).status, 403);
        const fresh = await api.request('/v1/auth/context', { headers: { cookie: frozen.cookie } });
        assert.notEqual(fresh.headers.getSetCookie()[0]?.split(';')[0], frozen.cookie);
        assert.equal((await fresh.json()).authentication_stage, 'ANONYMOUS');
      });
      await t.test('expired mail links cannot verify or reset the account', async () => {
        const rows = await pool.query(
          "UPDATE auth.mail_actions SET consumed_at=NULL,expires_at=clock_timestamp()-interval '1 second' RETURNING *",
        );
        for (const job of rows.rows) {
          const token = mailToken(config.secret, job);
          const r =
            job.purpose === 'VERIFY'
              ? await post('email/verify', { token })
              : await post('email/password-reset', { token, new_password: password });
          assert.equal(r.status, 409);
          assert.equal((await r.json()).code, 'TOKEN_EXPIRED');
        }
        assert.ok(rows.rows.length >= 2);
      });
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
      await t.test(
        'profile version, email ownership, old-address notice and password rotation',
        async () => {
          async function signIn() {
            const res = await post('email/login', { email, password: nextPassword });
            assert.equal(res.status, 200);
            const cookie = res.headers.getSetCookie()[0].split(';')[0];
            const ctx = await api.request('/v1/auth/context', { headers: { cookie } });
            return { ...headers, cookie, 'X-CSRF-Token': (await ctx.json()).csrf_token };
          }
          let h = await signIn();
          const session = () => api.request('/v1/auth/session', { headers: h });
          const account = (await (await session()).json()).account;
          const write = (path: string, body: unknown, method = 'POST') =>
            api.request('/v1/accounts/me' + path, {
              method,
              headers: h,
              body: JSON.stringify(body),
            });
          const rename = () =>
            write('', { expected_version: account.version, display_name: '変更後' }, 'PATCH');
          assert.equal((await rename()).status, 200);
          assert.equal((await rename()).status, 409);
          const newEmail = 'updated@example.invalid';
          assert.equal(
            (await write('/email-change-requests', { new_email: newEmail })).status,
            403,
          );
          await post('reauthentications/password', { password: nextPassword }, h);
          assert.equal(
            (await write('/email-change-requests', { new_email: newEmail })).status,
            202,
          );
          const token = await readToken();
          const lastRecipient = async () =>
            (await (await fetch(inboxUrl)).json()).items[0].Content.Headers.To;
          assert.deepEqual(await lastRecipient(), [newEmail]);
          assert.equal((await (await session()).json()).account.email, email);
          const result = await write('/email-change-confirmations', { token });
          assert.equal(result.status, 200);
          assert.equal((await result.json()).account_id, account.account_id);
          assert.equal((await session()).status, 401);
          assert.equal(await deliverNextMail(pool, config, send), true);
          assert.deepEqual(await lastRecipient(), [email]);
          email = newEmail;
          h = await signIn();
          await post('reauthentications/password', { password: nextPassword }, h);
          const replacement = randomBytes(24).toString('hex');
          assert.equal(
            (
              await write('/password', {
                current_password: nextPassword,
                new_password: replacement,
              })
            ).status,
            200,
          );
          assert.equal((await session()).status, 401);
          assert.equal((await post('email/login', { email, password: nextPassword })).status, 401);
          nextPassword = replacement;
        },
      );
      await t.test(
        'deletion blockers, revocation, preservation, purge and offline PostgreSQL restore',
        async () => {
          const logged = await post('email/login', { email, password: nextPassword });
          const session = logged.headers.getSetCookie()[0].split(';')[0];
          const account = (await logged.json()).account.account_id;
          const ctx = await api.request('/v1/auth/context', { headers: { cookie: session } });
          const who = {
            ...headers,
            cookie: session,
            'X-CSRF-Token': (await ctx.json()).csrf_token,
          };
          const deletion = () =>
            api.request('/v1/accounts/me/deletion', {
              method: 'POST',
              headers: who,
              body: JSON.stringify({ confirmed: true, reason: '試験' }),
            });
          assert.equal((await deletion()).status, 403);
          assert.equal(
            (await post('reauthentications/password', { password: nextPassword }, who)).status,
            200,
          );
          const event = randomUUID();
          await pool.query(
            "INSERT INTO public.events(id,owner_account_id,name,starts_at,ends_at) VALUES($1,$2,'試験',now(),now()+interval '1 hour')",
            [event, account],
          );
          const blocked = await deletion();
          assert.equal(blocked.status, 409);
          assert.equal((await blocked.json()).blockers[0].resource_id, event);
          await pool.query("UPDATE public.events SET lifecycle='COMPLETED' WHERE id=$1", [event]);
          const dockerPg = (...cmd: string[]) => exec('docker', ['exec', db.name, ...cmd]);
          await dockerPg(
            'pg_dump',
            '-U',
            'fespay_owner',
            '-Fc',
            '-f',
            '/tmp/before-deletion.dump',
            'fespay_test_foundation',
          );
          const accepted = await deletion();
          assert.equal(accepted.status, 202);
          const data = await accepted.json();
          assert.ok(
            Math.abs(
              Date.parse(data.profile_deletion_due_at) -
                Date.parse(data.requested_at) -
                30 * 86400000,
            ) < 10,
          );
          const inspect = (app: Pick<typeof api, 'request'>) =>
            app.request('/v1/auth/session', { headers: { cookie: session } });
          assert.equal((await inspect(api)).status, 401);
          assert.equal((await post('email/login', { email, password: nextPassword })).status, 401);
          const journal = await exportDeletionJournal(pool);
          assert.equal(journal.length, 1);
          assert.equal(await purgeNextProfile(pool), false);
          assert.equal(
            (
              await pool.query('SELECT 1 FROM public.account_profiles WHERE account_id=$1', [
                account,
              ])
            ).rowCount,
            1,
          );
          await dockerPg('createdb', '-U', 'fespay_owner', 'fespay_test_restored');
          await dockerPg(
            'pg_restore',
            '-U',
            'fespay_owner',
            '--exit-on-error',
            '-d',
            'fespay_test_restored',
            '/tmp/before-deletion.dump',
          );
          const url = new URL(db.appUrl);
          url.pathname = '/fespay_test_restored';
          const restored = new Pool({ connectionString: url.href });
          try {
            const restoredApp = createApp(
              async () => {},
              createSessionApi(config, createAuth(config, restored), restored),
            );
            assert.equal((await inspect(restoredApp)).status, 200);
            await replayDeletionJournal(restored, journal);
            assert.equal((await inspect(restoredApp)).status, 401);
            await replayDeletionJournal(restored, journal);
            assert.equal(
              (await restored.query('SELECT status FROM public.accounts WHERE id=$1', [account]))
                .rows[0].status,
              'DELETION_PENDING',
            );
          } finally {
            await restored.end();
          }
          await pool.query(
            "UPDATE public.account_deletions SET requested_at=now()-interval '31 days',profile_due_at=now()-interval '1 day' WHERE account_id=$1",
            [account],
          );
          await pool.query(
            "INSERT INTO public.profile_preservations(id,account_id,reason,review_at) VALUES(gen_random_uuid(),$1,'試験',now()+interval '1 day')",
            [account],
          );
          assert.equal(await purgeNextProfile(pool), false);
          await pool.query(
            'UPDATE public.profile_preservations SET released_at=now() WHERE account_id=$1',
            [account],
          );
          assert.equal(await purgeNextProfile(pool), true);
          assert.equal(
            (
              await pool.query('SELECT 1 FROM public.account_profiles WHERE account_id=$1', [
                account,
              ])
            ).rowCount,
            0,
          );
          assert.equal(
            (await pool.query('SELECT 1 FROM auth."user" WHERE email=$1', [email])).rowCount,
            0,
          );
          assert.equal(
            (
              await pool.query(
                "SELECT 1 FROM public.accounts WHERE id=$1 AND status='DELETED' AND auth_user_ref IS NULL",
                [account],
              )
            ).rowCount,
            1,
          );
          assert.equal(
            (await pool.query('SELECT 1 FROM public.events WHERE owner_account_id=$1', [account]))
              .rowCount,
            1,
          );
        },
      );
      t.diagnostic(validate());
    } finally {
      await exec('docker', ['rm', '-f', inbox]).catch(() => {});
      await pool.end();
      await db.stop();
    }
  },
);
