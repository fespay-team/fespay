import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { getMigrations } from 'better-auth/db/migration';
import { createAuth } from '../src/auth.js';
import { createApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { createPrivateEventAccess } from '../src/event-auth.js';
import { createSessionApi } from '../src/session-api.js';
import { tokenCodec, SESSION_COOKIE } from '../src/auth-tokens.js';
import { insertFinancialPolicy } from './financial-policy-fixture.js';
import { startDatabase } from './database.js';

test('isolated PostgreSQL migrations and fixed Better Auth adapter', { timeout: 120000 }, async t => {
  const db = await startDatabase();
  const owner = new Pool({ connectionString: db.adminUrl });
  const app = new Pool({ connectionString: db.appUrl });
  const delivered: string[] = [];
  try {
    await t.test('status before first apply is pending without creating schema', async () => {
      const state = await applyDevelopmentMigrations(db.adminUrl, '', true, true);
      assert.ok(state.length >= 3 && state.every(row => row.status === 'pending'));
      assert.equal((await owner.query("SELECT to_regclass('fespay_meta.migrations') AS relation")).rows[0].relation, null);
    });
    await t.test('first apply and simultaneous repeats preserve each migration exactly once', async () => {
      await applyDevelopmentMigrations(db.adminUrl, db.appPassword, true);
      await Promise.all([applyDevelopmentMigrations(db.adminUrl, db.appPassword, true), applyDevelopmentMigrations(db.adminUrl, db.appPassword, true)]);
      const manifest = JSON.parse(await readFile(new URL('../../../database/migrations/manifest.json',import.meta.url),'utf8'));
      assert.deepEqual((await owner.query('SELECT id FROM fespay_meta.migrations ORDER BY id')).rows.map(r=>r.id),manifest.map((m:{id:string})=>m.id));
      const businessSchema = await readFile(new URL('../../../docs/design/database/sql/initial-schema-draft.sql', import.meta.url), 'utf8');
      const expectedTables = [...businessSchema.matchAll(/^CREATE TABLE ([a-z_]+) \(/gm)].map(match => match[1]);
      expectedTables.push('account_deletions', 'profile_preservations', 'event_financial_policy_versions');
      const actualTables = await owner.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY table_name");
      assert.deepEqual(actualTables.rows.map(row => row.table_name), expectedTables.sort());
      assert.equal(Number((await owner.query("SELECT count(*) FROM information_schema.tables WHERE table_schema='auth' AND table_name IN ('user','session','account','twoFactor','verification')")).rows[0].count), 5);
    });
    await t.test('recorded checksum drift refuses application', async () => {
      const original = (await owner.query("SELECT sha256 FROM fespay_meta.migrations WHERE id='0001-business'")).rows[0].sha256;
      await owner.query("UPDATE fespay_meta.migrations SET sha256='invalid' WHERE id='0001-business'");
      try { await assert.rejects(applyDevelopmentMigrations(db.adminUrl, db.appPassword, true), /Applied migration checksum mismatch/); }
      finally { await owner.query("UPDATE fespay_meta.migrations SET sha256=$1 WHERE id='0001-business'", [original]); }
    });
    await t.test('app role cannot change schema or migration history', async () => {
      for (const sql of ['CREATE TABLE public.forbidden(id int)', 'CREATE TABLE auth.forbidden(id int)', 'SELECT * FROM fespay_meta.migrations']) {
        await assert.rejects(app.query(sql), (error: unknown) => (error as { code: string }).code === '42501');
      }
    });
    const config = readConfig({ DATABASE_URL: db.appUrl, BETTER_AUTH_SECRET: randomBytes(32).toString('hex'), APP_ORIGIN: 'https://fespay.test' });
    const auth = createAuth(config, app, async message => { delivered.push(message.url); });
    await t.test('fixed config requires no additional Better Auth migration', async () => {
      const state = await getMigrations(auth.options);
      assert.equal(state.toBeCreated.length + state.toBeAdded.length + state.toBeAddedIndexes.length, 0);
      assert.equal(state.unsafeChanges.length + state.schemaProblems.length, 0);
      const expected = await readFile(new URL('../../../database/migrations/0002-auth.sql', import.meta.url), 'utf8');
      assert.match(expected, /"auth"\."twoFactor"/);
    });
    const email = 'fixture@example.test';
    const password = randomBytes(24).toString('hex');
    const call = (path: string, body?: object, cookie?: string, origin = config.origin) => auth.handler(new Request(config.origin+'/api/auth/'+path, {
      method: body ? 'POST' : 'GET',
      headers: { ...(body ? { 'content-type': 'application/json', origin } : {}), ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }));
    let cookie = '';
    await t.test('unverified email cannot create a signed-in session', async () => {
      const signup = await call('sign-up/email', { email, password, name: 'Fixture' });
      assert.equal(signup.status, 200);
      assert.equal((await signup.json()).token, null);
      assert.equal(delivered.length, 1);
      assert.equal((await call('sign-in/email', { email, password })).status, 403);
      assert.equal(await auth.api.getSession({ headers: new Headers() }), null);
    });
    await t.test('verified login uses the contract cookie and hashed password', async () => {
      assert.ok((await auth.handler(new Request(delivered[0]))).status < 400);
      assert.ok(!(await call('sign-in/email', { email, password: 'incorrect-password' })).ok);
      const signin = await call('sign-in/email', { email, password });
      assert.equal(signin.status, 200);
      const cookies = signin.headers.getSetCookie();
      const session = cookies.find(value => value.startsWith('__Host-fespay.session='));
      assert.ok(session);
      for (const attribute of ['Secure', 'HttpOnly', 'SameSite=Lax', 'Path=/']) assert.ok(session.toLowerCase().includes(attribute.toLowerCase()));
      assert.ok(!/;\s*Domain=/i.test(session));
      cookie = cookies.map(value => value.split(';')[0]).join('; ');
      assert.ok(await auth.api.getSession({ headers: new Headers({ cookie }) }));
      const stored = (await owner.query('SELECT password FROM auth.account WHERE "providerId"=$1', ['credential'])).rows[0].password;
      assert.ok(stored && stored !== password);
    });
    await t.test('foreign Origin is rejected by the internal handler', async () => {
      assert.equal((await call('sign-out', {}, cookie, 'https://untrusted.test')).status, 403);
    });
    await t.test('deleted session is rejected on the next call without cookie cache', async () => {
      assert.ok(cookie);
      assert.ok(await auth.api.getSession({ headers: new Headers({ cookie }) }));
      await owner.query('DELETE FROM auth.session');
      assert.equal(await auth.api.getSession({ headers: new Headers({ cookie }) }), null);
    });
    await t.test('sign-out revokes a newly issued session', async () => {
      const signin = await call('sign-in/email', { email, password });
      const current = signin.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      assert.ok(await auth.api.getSession({ headers: new Headers({ cookie: current }) }));
      assert.equal((await call('sign-out', {}, current)).status, 200);
      assert.equal(await auth.api.getSession({ headers: new Headers({ cookie: current }) }), null);
    });

    await t.test('public event discovery and guide reads enforce publication and OpenAPI shape', async () => {
      const ownerId = '00000000-0000-4000-8000-000000000031';
      await owner.query('INSERT INTO public.accounts(id) VALUES($1)', [ownerId]);
      await owner.query(
        'INSERT INTO public.account_profiles(id,account_id,email,email_verified_at,display_name) VALUES(gen_random_uuid(),$1,$2,clock_timestamp(),$3)',
        [ownerId, email, 'Fixture Owner'],
      );
      const ownerSignin = await call('sign-in/email', { email, password });
      const ownerCookie = ownerSignin.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      const ownerSession = await auth.api.getSession({ headers: new Headers({ cookie: ownerCookie }) });
      assert.ok(ownerSession);
      await owner.query('UPDATE public.accounts SET auth_user_ref=$1 WHERE id=$2', [ownerSession.user.id, ownerId]);
      const publishedId = '00000000-0000-4000-8000-000000000032';
      const unlistedId = '00000000-0000-4000-8000-000000000033';
      const privateId = '00000000-0000-4000-8000-000000000034';
      const futureId = '00000000-0000-4000-8000-000000000035';
      const publicListedId = '00000000-0000-4000-8000-000000000036';
      const publicUnlistedId = '00000000-0000-4000-8000-000000000037';
      const draftId = '00000000-0000-4000-8000-000000000039';
      const window = (start: string, end: string) => ({ starts_at: start, ends_at: end });
      const settings = {
        charge_window: window('2027-05-01T00:00:00.123100+09:00', '2027-05-01T00:00:00.123900+09:00'),
        payment_window: window('2027-05-01T00:00:00.1Z', '2027-05-01T09:00:00.1000001+09:00'),
        transfer_window: window('2027-05-01T00:00:00Z', '2027-05-03T00:00:00Z'),
        transfer_enabled: false,
        cash_refund_enabled: true,
        cash_refund_window: window('2027-05-03T00:00:00Z', '2027-05-03T02:00:00Z'),
        cash_refund_location: '受付',
        cash_refund_contact: { https_url: 'https://example.test/refund' },
        expiration_at: '2027-05-02T00:00:00.123456Z',
        expiration_terms: '',
        mobile_orders_enabled: false,
        settlement_cash_refund_window: window('2027-05-03T00:00:00Z', '2027-05-03T02:00:00Z'),
        settlement_cash_refund_location: '本部',
        settlement_cash_refund_contact: { verified_email: 'event@example.test' },
      };
      const addEvent = async (
        id: string,
        listed: boolean,
        guidePublic: boolean,
        day: number,
        mode: 'PUBLIC' | 'PASSWORD' = 'PASSWORD',
        lifecycle = 'PUBLISHED',
        startsAt = `2027-05-0${day}T01:00:00Z`,
        endsAt = `2027-05-0${day}T09:00:00Z`,
      ) => {
        await owner.query(
          `INSERT INTO public.events(id,owner_account_id,name,lifecycle,listed,guide_public,guide,
                                    participation_mode,starts_at,ends_at)
           VALUES($1,$2,$3,$10,$4,$5,$6,$7,$8,$9)`,
          [id, ownerId, `学園祭${day}`, listed, guidePublic,
            JSON.stringify({ description: '案内文', organizer_name: '実行委員会', venue: '中央広場', contact: { verified_email: 'public@example.test' } }), mode, startsAt, endsAt, lifecycle],
        );
        await owner.query(
          'INSERT INTO public.event_policies(id,event_id,policy_version,terms,effective_at,created_by) VALUES(gen_random_uuid(),$1,2,$2,now(),$3)',
          [id, JSON.stringify({ participation_terms: '条件に同意してください' }), ownerId],
        );
        await insertFinancialPolicy(owner, id, ownerId, 1, settings);
        await owner.query(
          'INSERT INTO public.event_settings(id,event_id,policy_version,version,settings,financial_policy_version) VALUES(gen_random_uuid(),$1,2,3,$2,1)',
          [id, JSON.stringify(settings)],
        );
      };
      await addEvent(publishedId, true, true, 1, 'PASSWORD', 'PUBLISHED',
        '2027-05-01T00:00:00.123100+09:00', '2027-05-01T00:00:00.123900+09:00');
      await addEvent(unlistedId, false, true, 2);
      await addEvent(privateId, true, false, 3);
      await addEvent(futureId, true, true, 4);
      await addEvent(publicListedId, true, true, 5, 'PUBLIC');
      await addEvent(publicUnlistedId, false, true, 6, 'PUBLIC');
      await addEvent(draftId, true, true, 7, 'PUBLIC', 'DRAFT');
      const sessionApi = createSessionApi(config, auth, app);
      const api = createApp(async () => {}, sessionApi, app, createPrivateEventAccess(sessionApi), config.secret);
      const contractRecords: Array<Record<string, unknown>> = [];
      const get = async (target: typeof api, path: string, headers?: Headers) => {
        const response = await target.request(path, { headers });
        const body = await response.json();
        const requestPath = path.split('?')[0];
        contractRecords.push({
          path: requestPath?.replace(/^\/v1\/events\/[^/]+$/, '/v1/events/{event_id}'),
          method: 'GET',
          status: response.status,
          headers: {
            'cache-control': response.headers.get('cache-control'),
            'x-fespay-contract-revision': response.headers.get('x-fespay-contract-revision'),
            'x-fespay-min-write-revision': response.headers.get('x-fespay-min-write-revision'),
          },
          body,
        });
        return { response, body };
      };
      const firstQuery = 'name=%E5%AD%A6%E5%9C%92%E7%A5%AD&venue=%E4%B8%AD%E5%A4%AE&limit=1';
      const listed = await get(api, `/v1/events?${firstQuery}`);
      assert.equal(listed.response.status, 200);
      assert.equal(listed.response.headers.get('set-cookie'), null);
      assert.equal(listed.response.headers.get('cache-control'), 'no-store');
      assert.equal(listed.response.headers.get('x-fespay-contract-revision'), '1');
      assert.equal(listed.response.headers.get('x-fespay-min-write-revision'), '1');
      const first = listed.body as { items: Array<Record<string, unknown>>; next_cursor: string | null; checked_at: string };
      assert.equal(first.items.length, 1);
      assert.equal(first.items[0]?.event_id, publishedId);
      assert.equal(first.items[0]?.participation_mode, 'PASSWORD');
      assert.equal(first.items[0]?.noindex, false);
      assert.equal(first.items[0]?.organizer_name, '実行委員会');
      assert.equal(first.items[0]?.owner_account_id, undefined);
      assert.equal((first.items[0]?.public_policy as { version: string }).version, '3');
      assert.equal(first.items[0]?.terms_version, '2');
      assert.equal((first.items[0]?.public_policy as { charge_window: { starts_at: string; ends_at: string } }).charge_window.starts_at, '2027-04-30T15:00:00.123100Z');
      assert.equal((first.items[0]?.public_policy as { charge_window: { starts_at: string; ends_at: string } }).charge_window.ends_at, '2027-04-30T15:00:00.123900Z');
      assert.equal((first.items[0]?.public_policy as { payment_window: { starts_at: string; ends_at: string } }).payment_window.starts_at, '2027-05-01T00:00:00.1Z');
      assert.equal((first.items[0]?.public_policy as { payment_window: { starts_at: string; ends_at: string } }).payment_window.ends_at, '2027-05-01T00:00:00.1000001Z');
      assert.equal((first.items[0]?.public_policy as { transfer_window: { starts_at: string } }).transfer_window.starts_at, '2027-05-01T00:00:00Z');
      assert.equal((first.items[0]?.public_policy as { expiration_at: string }).expiration_at, '2027-05-02T00:00:00.123456Z');
      assert.equal((first.items[0]?.hosting_window as { starts_at: string; ends_at: string }).starts_at, '2027-04-30T15:00:00.123100Z');
      assert.equal((first.items[0]?.hosting_window as { starts_at: string; ends_at: string }).ends_at, '2027-04-30T15:00:00.123900Z');
      assert.deepEqual(Object.keys(first.items[0]!).sort(), [
        'event_id', 'name', 'description', 'organizer_name', 'venue', 'contact', 'hosting_window',
        'listed', 'guide_public', 'participation_mode', 'lifecycle', 'version', 'terms_version',
        'participation_terms', 'noindex', 'checked_at', 'public_policy',
      ].sort());
      assert.ok(first.next_cursor);
      const second = await get(api, `/v1/events?${firstQuery}&cursor=${encodeURIComponent(first.next_cursor)}`);
      assert.equal(second.response.status, 200);
      const secondBody = second.body as { items: Array<{ event_id: string }>; next_cursor: string | null };
      assert.equal(secondBody.items[0]?.event_id, futureId);
      assert.ok(secondBody.next_cursor);
      const third = await get(api, `/v1/events?${firstQuery}&cursor=${encodeURIComponent(secondBody.next_cursor)}`);
      assert.equal((third.body as { items: Array<{ event_id: string }> }).items[0]?.event_id, publicListedId);
      const cursorCodec = tokenCodec(config.secret);
      const firstCursorData = cursorCodec.read('public-events-cursor-v1', first.next_cursor) as { issuedAt: number; expires: number };
      assert.equal(firstCursorData.expires - firstCursorData.issuedAt, 30 * 60 * 1000);
      const withCursor = (query: string, cursor: string) => `/v1/events?${query}&cursor=${encodeURIComponent(cursor)}`;
      const changedFilters = await get(api, withCursor('name=%E5%AD%A6%E5%9C%92%E7%A5%AD&venue=%E5%88%A5%E4%BC%9A%E5%A0%B4&limit=1', first.next_cursor));
      assert.equal(changedFilters.response.status, 422);
      assert.equal((changedFilters.body as { code: string }).code, 'CURSOR_INVALID');
      const changedDate = await get(api, withCursor(`${firstQuery}&hosting_date=2027-05-01`, first.next_cursor));
      assert.equal(changedDate.response.status, 422);
      assert.equal((changedDate.body as { code: string }).code, 'CURSOR_INVALID');
      const [cursorPayload, cursorSignature] = first.next_cursor.split('.');
      const tamperedCursor = `${cursorPayload}.${cursorSignature[0] === 'A' ? 'B' : 'A'}${cursorSignature.slice(1)}`;
      const tampered = await get(api, withCursor(firstQuery, tamperedCursor));
      assert.equal(tampered.response.status, 422);
      assert.equal((tampered.body as { code: string }).code, 'CURSOR_INVALID');
      const cursorPosition = { startsAt: '2027-05-01T01:00:00.000000Z', eventId: publishedId };
      const cursorFilters = { name: '学園祭', venue: '中央広場', hostingDate: null };
      const expiredAt = Date.now() - 60_000;
      const expiredCursor = cursorCodec.sign('public-events-cursor-v1', {
        ...cursorFilters, ...cursorPosition, issuedAt: expiredAt - 30 * 60 * 1000, expires: expiredAt,
      });
      const expiredCursorResponse = await get(api, withCursor(firstQuery, expiredCursor));
      assert.equal(expiredCursorResponse.response.status, 422);
      assert.equal((expiredCursorResponse.body as { code: string }).code, 'CURSOR_INVALID');
      const wrongPurposeCursor = cursorCodec.sign('sessions-cursor-v1', {
        ...cursorFilters, ...cursorPosition, issuedAt: Date.now(), expires: Date.now() + 30 * 60 * 1000,
      });
      const wrongPurpose = await get(api, withCursor(firstQuery, wrongPurposeCursor));
      assert.equal(wrongPurpose.response.status, 422);
      assert.equal((wrongPurpose.body as { code: string }).code, 'CURSOR_INVALID');
      const tokyoDate = await get(api, '/v1/events?hosting_date=2027-05-01');
      assert.equal(tokyoDate.response.status, 200);
      assert.deepEqual(
        (tokyoDate.body as { items: Array<{ event_id: string }> }).items.map((item) => item.event_id),
        [publishedId],
      );
      assert.equal((await get(api, '/v1/events?limit=101')).response.status, 422);
      assert.equal((await get(api, '/v1/events?cursor=bad')).response.status, 422);
      const draftListed = await get(api, '/v1/events?name=%E5%AD%A6%E5%9C%92%E7%A5%AD7');
      assert.deepEqual((draftListed.body as { items: unknown[] }).items, []);
      assert.equal((await get(api, `/v1/events/${draftId}`)).response.status, 404);
      const draftGuide = await get(api, `/v1/events/${draftId}`, new Headers({ cookie: ownerCookie }));
      assert.equal(draftGuide.response.status, 200);
      assert.equal(draftGuide.response.headers.get('x-robots-tag'), 'noindex');
      assert.equal((draftGuide.body as { noindex: boolean }).noindex, true);
      const unlisted = await get(api, `/v1/events/${unlistedId}`);
      assert.equal(unlisted.response.status, 200);
      assert.equal(unlisted.response.headers.get('x-robots-tag'), 'noindex');
      assert.equal(unlisted.response.headers.get('x-fespay-contract-revision'), '1');
      assert.equal((unlisted.body as { noindex: boolean }).noindex, true);
      const publicUnlisted = await get(api, `/v1/events/${publicUnlistedId}`);
      assert.equal((publicUnlisted.body as { participation_mode: string; noindex: boolean }).participation_mode, 'PUBLIC');
      assert.equal((publicUnlisted.body as { noindex: boolean }).noindex, true);
      assert.equal((publicUnlisted.body as { public_policy: { version: string } }).public_policy.version, '3');
      assert.equal((publicUnlisted.body as { terms_version: string }).terms_version, '2');
      const hiddenBeforeChange = await get(api, '/v1/events?name=%E5%AD%A6%E5%9C%92%E7%A5%AD2');
      assert.deepEqual((hiddenBeforeChange.body as { items: unknown[] }).items, []);
      await owner.query('UPDATE public.events SET listed=true WHERE id=$1', [unlistedId]);
      const listedAfterChange = await get(api, '/v1/events?name=%E5%AD%A6%E5%9C%92%E7%A5%AD2');
      assert.deepEqual((listedAfterChange.body as { items: Array<{ event_id: string }> }).items.map((item) => item.event_id), [unlistedId]);
      await owner.query('UPDATE public.events SET listed=false WHERE id=$1', [unlistedId]);
      const hiddenAfterChange = await get(api, '/v1/events?name=%E5%AD%A6%E5%9C%92%E7%A5%AD2');
      assert.deepEqual((hiddenAfterChange.body as { items: unknown[] }).items, []);
      assert.equal((await get(api, `/v1/events/${privateId}`)).response.status, 404);
      assert.equal((await get(api, `/v1/events/${privateId}?limit=1`)).response.status, 404);
      assert.equal((await get(api, '/v1/events/00000000-0000-4000-8000-000000000099?limit=1')).response.status, 404);
      const publicDetailWithQuery = await get(api, `/v1/events/${publishedId}?limit=1`);
      assert.equal(publicDetailWithQuery.response.status, 422);
      assert.equal((publicDetailWithQuery.body as { code: string }).code, 'VALIDATION_ERROR');
      assert.equal((await get(api, `/v1/events/${publishedId}`)).response.headers.get('set-cookie'), null);
      const preciseDetail = await get(api, `/v1/events/${publishedId}`);
      assert.equal(preciseDetail.response.status, 200);
      assert.equal((preciseDetail.body as { public_policy: { charge_window: { starts_at: string; ends_at: string } } }).public_policy.charge_window.starts_at, '2027-04-30T15:00:00.123100Z');
      assert.equal((preciseDetail.body as { public_policy: { charge_window: { starts_at: string; ends_at: string } } }).public_policy.charge_window.ends_at, '2027-04-30T15:00:00.123900Z');

      const privateAnonymous = await get(api, `/v1/events/${privateId}`);
      const nonexistentAnonymous = await get(api, '/v1/events/00000000-0000-4000-8000-000000000099');
      const errorSignature = (result: Awaited<ReturnType<typeof get>>) => {
        const { request_id: _requestId, ...body } = result.body as Record<string, unknown>;
        return {
          status: result.response.status,
          headers: {
            cacheControl: result.response.headers.get('cache-control'),
            contractRevision: result.response.headers.get('x-fespay-contract-revision'),
            minWriteRevision: result.response.headers.get('x-fespay-min-write-revision'),
            robots: result.response.headers.get('x-robots-tag'),
            setCookie: result.response.headers.get('set-cookie'),
            contentType: result.response.headers.get('content-type'),
          },
          body,
        };
      };
      assert.deepEqual(errorSignature(privateAnonymous), errorSignature(nonexistentAnonymous));
      const malformedCookie = await get(api, `/v1/events/${privateId}`, new Headers({
        cookie: `${SESSION_COOKIE}=first; ${SESSION_COOKIE}=second`,
      }));
      assert.deepEqual(errorSignature(malformedCookie), errorSignature(nonexistentAnonymous));

      const ownerSessionId = ownerSession.session.id;
      await owner.query(
        `UPDATE auth.session SET "createdAt"=clock_timestamp()-interval '10 days',
          "updatedAt"=clock_timestamp()-interval '6 days',
          "expiresAt"=clock_timestamp()+interval '1 day' WHERE id=$1`,
        [ownerSessionId],
      );
      const privateGuide = await get(api, `/v1/events/${privateId}`, new Headers({ cookie: ownerCookie }));
      assert.equal(privateGuide.response.status, 200);
      const refreshedCookie = privateGuide.response.headers.get('set-cookie') ?? '';
      assert.ok(refreshedCookie.includes(`${SESSION_COOKIE}=`));
      for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/'])
        assert.ok(refreshedCookie.toLowerCase().includes(attribute.toLowerCase()));
      assert.equal(privateGuide.response.headers.get('x-robots-tag'), 'noindex');
      assert.equal((privateGuide.body as { noindex: boolean }).noindex, true);
      assert.equal((privateGuide.body as Record<string, unknown>).owner_account_id, undefined);

      const sessionBeforeBadQuery = (await owner.query('SELECT "updatedAt" FROM auth.session WHERE id=$1', [ownerSessionId])).rows[0].updatedAt as Date;
      const ownerBadQuery = await get(api, `/v1/events/${privateId}?limit=1`, new Headers({ cookie: ownerCookie }));
      assert.equal(ownerBadQuery.response.status, 422);
      assert.equal((ownerBadQuery.body as { code: string }).code, 'VALIDATION_ERROR');
      assert.equal(ownerBadQuery.response.headers.get('set-cookie'), null);
      const sessionAfterBadQuery = (await owner.query('SELECT "updatedAt" FROM auth.session WHERE id=$1', [ownerSessionId])).rows[0].updatedAt as Date;
      assert.equal(sessionAfterBadQuery.getTime(), sessionBeforeBadQuery.getTime());
      const renewed = (await owner.query('SELECT "createdAt","updatedAt","expiresAt" FROM auth.session WHERE id=$1', [ownerSessionId])).rows[0];
      assert.ok(renewed.updatedAt.getTime() > Date.now() - 5000);
      assert.ok(Math.abs(renewed.expiresAt.getTime() - (renewed.updatedAt.getTime() + 7 * 86400000)) < 5000);
      const renewedMaxAge = Number(/Max-Age=(\d+)/.exec(refreshedCookie)?.[1]);
      assert.ok(renewedMaxAge >= 7 * 86400 - 10 && renewedMaxAge <= 7 * 86400);

      await owner.query(
        `UPDATE auth.session SET "createdAt"=clock_timestamp()-interval '29 days',
          "updatedAt"=clock_timestamp()-interval '1 day',
          "expiresAt"=clock_timestamp()+interval '6 days' WHERE id=$1`,
        [ownerSessionId],
      );
      const absoluteNear = await get(api, `/v1/events/${privateId}`, new Headers({ cookie: ownerCookie }));
      assert.equal(absoluteNear.response.status, 200);
      const absoluteSession = (await owner.query('SELECT "createdAt","updatedAt","expiresAt" FROM auth.session WHERE id=$1', [ownerSessionId])).rows[0];
      assert.ok(Math.abs(absoluteSession.expiresAt.getTime() - (absoluteSession.createdAt.getTime() + 30 * 86400000)) < 5000);
      const absoluteCookie = absoluteNear.response.headers.get('set-cookie') ?? '';
      const absoluteMaxAge = Number(/Max-Age=(\d+)/.exec(absoluteCookie)?.[1]);
      assert.ok(absoluteMaxAge > 0 && absoluteMaxAge < 2 * 86400);

      const ownerSessionBeforeUnverified = (await owner.query('SELECT "updatedAt" FROM auth.session WHERE id=$1', [ownerSessionId])).rows[0].updatedAt as Date;
      await owner.query('UPDATE auth."user" SET "emailVerified"=false WHERE id=$1', [ownerSession.user.id]);
      const unverifiedOwner = await get(api, `/v1/events/${privateId}`, new Headers({ cookie: ownerCookie }));
      assert.deepEqual(errorSignature(unverifiedOwner), errorSignature(nonexistentAnonymous));
      assert.equal(unverifiedOwner.response.headers.get('set-cookie'), null);
      await owner.query('UPDATE auth."user" SET "emailVerified"=true WHERE id=$1', [ownerSession.user.id]);
      const ownerSessionAfterUnverified = (await owner.query('SELECT "updatedAt" FROM auth.session WHERE id=$1', [ownerSessionId])).rows[0].updatedAt as Date;
      assert.equal(ownerSessionAfterUnverified.getTime(), ownerSessionBeforeUnverified.getTime());

      const outsiderEmail = 'outsider@example.test';
      const outsiderPassword = randomBytes(24).toString('hex');
      const outsiderSignup = await auth.handler(new Request(config.origin + '/api/auth/sign-up/email', {
        method: 'POST', headers: { 'content-type': 'application/json', origin: config.origin },
        body: JSON.stringify({ email: outsiderEmail, password: outsiderPassword, name: 'Outsider' }),
      }));
      assert.equal(outsiderSignup.status, 200);
      const outsiderVerification = await auth.handler(new Request(delivered[1]!));
      assert.ok(outsiderVerification.status < 400);
      const outsiderSignin = await auth.handler(new Request(config.origin + '/api/auth/sign-in/email', {
        method: 'POST', headers: { 'content-type': 'application/json', origin: config.origin },
        body: JSON.stringify({ email: outsiderEmail, password: outsiderPassword }),
      }));
      assert.equal(outsiderSignin.status, 200);
      const outsiderCookie = outsiderSignin.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      const outsiderSession = await auth.api.getSession({ headers: new Headers({ cookie: outsiderCookie }) });
      assert.ok(outsiderSession);
      const outsiderAccount = '00000000-0000-4000-8000-000000000038';
      await owner.query('INSERT INTO public.accounts(id,auth_user_ref) VALUES($1,$2)', [
        outsiderAccount, outsiderSession.user.id,
      ]);
      await owner.query(
        'INSERT INTO public.account_profiles(id,account_id,email,email_verified_at,display_name) VALUES(gen_random_uuid(),$1,$2,clock_timestamp(),$3)',
        [outsiderAccount, outsiderEmail, 'Fixture Outsider'],
      );
      const outsiderPrivate = await get(api, `/v1/events/${privateId}`, new Headers({ cookie: outsiderCookie }));
      assert.deepEqual(errorSignature(outsiderPrivate), errorSignature(nonexistentAnonymous));
      const outsiderSessionBefore = (await owner.query('SELECT "updatedAt" FROM auth.session WHERE id=$1', [outsiderSession.session.id])).rows[0].updatedAt as Date;
      await owner.query('UPDATE auth.session SET "updatedAt"=clock_timestamp()-interval \'6 days\' WHERE id=$1', [outsiderSession.session.id]);
      assert.equal((await get(api, `/v1/events/${privateId}`, new Headers({ cookie: outsiderCookie }))).response.status, 404);
      const outsiderSessionAfter = (await owner.query('SELECT "updatedAt" FROM auth.session WHERE id=$1', [outsiderSession.session.id])).rows[0].updatedAt as Date;
      assert.ok(outsiderSessionAfter.getTime() < Date.now() - 5 * 86400000);
      assert.ok(outsiderSessionAfter.getTime() < outsiderSessionBefore.getTime());
      await owner.query('UPDATE public.accounts SET status=\'DELETED\' WHERE id=$1', [outsiderAccount]);
      const deletedOwner = await get(api, `/v1/events/${privateId}`, new Headers({ cookie: outsiderCookie }));
      assert.deepEqual(errorSignature(deletedOwner), errorSignature(nonexistentAnonymous));

      await owner.query('UPDATE public.auth_contexts SET revoked_at=clock_timestamp() WHERE auth_session_ref=$1', [ownerSessionId]);
      const revokedOwner = await get(api, `/v1/events/${privateId}`, new Headers({ cookie: ownerCookie }));
      assert.deepEqual(errorSignature(revokedOwner), errorSignature(nonexistentAnonymous));
      assert.equal(await owner.query('SELECT 1 FROM auth.session WHERE id=$1', [ownerSessionId]).then(result => result.rowCount), 0);
      const expiredSignin = await call('sign-in/email', { email, password });
      const expiredCookie = expiredSignin.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      const expiredSession = await auth.api.getSession({ headers: new Headers({ cookie: expiredCookie }) });
      assert.ok(expiredSession);
      await owner.query('UPDATE auth.session SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [expiredSession.session.id]);
      const expiredAccess = await get(api, `/v1/events/${privateId}`, new Headers({ cookie: expiredCookie }));
      assert.deepEqual(errorSignature(expiredAccess), errorSignature(nonexistentAnonymous));
      assert.equal(expiredAccess.response.headers.get('set-cookie'), null);

      const originalSettings = structuredClone(settings);
      const invalidSettings = [
        { ...settings, charge_window: { starts_at: '2027-05-01', ends_at: '2027-05-03T00:00:00Z' } },
        { ...settings, charge_window: { starts_at: '2027-02-30T00:00:00Z', ends_at: '2027-03-01T00:00:00Z' } },
        { ...settings, charge_window: { starts_at: '2027-05-01T00:00:00+24:00', ends_at: '2027-05-02T00:00:00Z' } },
        { ...settings, charge_window: { starts_at: '2027-05-01T00:00:00.123900Z', ends_at: '2027-05-01T00:00:00.123100Z' } },
        { ...settings, charge_window: { starts_at: '2027-05-01T00:00:00.123100Z', ends_at: '2027-05-01T09:00:00.123100+09:00' } },
        { ...settings, charge_window: { starts_at: '2027-05-03T00:00:00Z', ends_at: '2027-05-01T00:00:00Z' } },
        { ...settings, expiration_at: '2027-02-30T00:00:00Z' },
      ];
      try {
        for (const [index, invalid] of invalidSettings.entries()) {
          const version = index + 2;
          await insertFinancialPolicy(owner, publishedId, ownerId, version, invalid);
          await owner.query('UPDATE public.event_settings SET settings=$1, financial_policy_version=$3 WHERE event_id=$2', [JSON.stringify(invalid), publishedId, version]);
          for (const path of ['/v1/events?name=%E5%AD%A6%E5%9C%92%E7%A5%AD1', `/v1/events/${publishedId}`]) {
            const badDate = await get(api, path);
            assert.equal(badDate.response.status, 503);
            assert.equal((badDate.body as { code: string }).code, 'DEPENDENCY_UNAVAILABLE');
          }
        }
      } finally {
        await owner.query('UPDATE public.event_settings SET settings=$1, financial_policy_version=1 WHERE event_id=$2', [JSON.stringify(originalSettings), publishedId]);
      }
      assert.equal((await get(api, '/v1/events/not-a-uuid')).response.status, 422);
      assert.equal((await get(api, '/v1/events/00000000-0000-4000-8000-000000000099')).response.status, 404);

      const localPython = fileURLToPath(new URL('../../../.venv/bin/python', import.meta.url));
      const python = process.env.PYTHON ?? (await access(localPython).then(() => localPython, () => 'python3'));
      const validation = spawnSync(python, [fileURLToPath(new URL('./validate-responses.py', import.meta.url))], {
        input: JSON.stringify(contractRecords), encoding: 'utf8',
      });
      assert.equal(validation.status, 0, validation.stderr);
      t.diagnostic(validation.stdout.trim());
    });
  } finally { await app.end(); await owner.end(); await db.stop(); }
});
