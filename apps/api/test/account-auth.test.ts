import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { Pool } from 'pg';
import { createAuth } from '../src/auth.js';
import { createSessionApi } from '../src/session-api.js';
import { createApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { deliverNextMail, smtpDelivery } from '../src/auth-mail-worker.js';
import { startDatabase } from './database.js';

const exec = promisify(execFile);
const mailImage = 'mailhog/mailhog@sha256:8d76a3d4ffa32a3661311944007a415332c4bb855657f4f6c57996405c009bea';

test('public account authentication with PostgreSQL and an isolated SMTP inbox', {timeout:120000}, async t => {
  const db = await startDatabase();
  const pool = new Pool({connectionString:db.appUrl});
  const inbox = 'fespay-auth-mail-' + randomUUID();
  try {
    await applyDevelopmentMigrations(db.adminUrl,db.appPassword,true);
    await exec('docker',['run','--detach','--name',inbox,'-p','127.0.0.1::8025','-p','127.0.0.1::1025',mailImage]);
    const port = async (n: string) => (await exec('docker',['port',inbox,n])).stdout.trim().split(':').at(-1);
    const inboxUrl = 'http://127.0.0.1:' + await port('8025/tcp') + '/api/v2/messages';
    const send = smtpDelivery('smtp://127.0.0.1:' + await port('1025/tcp'),'FesPay <test@fespay.invalid>');
    const config = readConfig({DATABASE_URL:db.appUrl,BETTER_AUTH_SECRET:randomBytes(32).toString('hex'),APP_ORIGIN:'https://fespay.test'});
    const auth = createAuth(config,pool);
    const api = createApp(async()=>{},createSessionApi(config,auth,pool));
    const context = await api.request('/v1/auth/context');
    const cookie = context.headers.getSetCookie()[0].split(';')[0];
    const headers = { origin:config.origin, cookie, 'content-type':'application/json','X-CSRF-Token':(await context.json()).csrf_token,'X-FesPay-Client-Revision':'1' };
    const post = (path:string, body:unknown, h=headers) => api.request('/v1/auth/'+path,{method:'POST',headers:h,body:JSON.stringify(body)});
    const email = 'test@example.invalid';
    const password = randomBytes(24).toString('hex');
    const nextPassword = randomBytes(24).toString('hex');
    async function readToken() {
      assert.ok(await deliverNextMail(pool,config,send));
      const response = await fetch(inboxUrl);
      assert.ok(response.ok);
      const message = (await response.json()).items[0].Content;
      const raw = message.Headers['Content-Transfer-Encoding'][0] === 'base64'
        ? Buffer.from(message.Body,'base64').toString() : message.Body.replace(/=\r?\n/g,'').replace(/=3D/g,'=');
      const url = new URL(raw.match(/https:\/\/fespay\.test\/\S+/)![0]);
      assert.equal(url.search,'');
      return new URLSearchParams(url.hash.slice(1)).get('token')!;
    }
    await t.test('verification via SMTP is purpose-bound and single use, even concurrently',async()=>{
      assert.equal((await post('email/register',{email,password,display_name:'Test',terms_version:'1',accepted:true})).status,202);
      const token = await readToken();
      assert.equal((await post('email/password-reset',{token,new_password:nextPassword})).status,401);
      const statuses = await Promise.all([post('email/verify',{token}),post('email/verify',{token})]);
      assert.deepEqual(statuses.map(r=>r.status).sort(),[200,409]);
      assert.ok((await pool.query('SELECT email_verified_at FROM public.account_profiles')).rows[0].email_verified_at);
    });
    await t.test('reset request is uniform, throttled, and SMTP reset revokes all sessions',async()=>{
      const previous = await auth.api.signInEmail({body:{email,password},asResponse:true});
      assert.equal(previous.status,200);
      for(const addr of [email,email,'unknown@example.invalid'])
        assert.equal((await post('email/password-reset-requests',{email:addr})).status,202);
      const token = await readToken();
      assert.equal(await deliverNextMail(pool,config,send),false);
      assert.equal((await post('email/password-reset',{token,new_password:nextPassword})).status,200);
      assert.equal((await post('email/password-reset',{token,new_password:password})).status,409);
      assert.equal((await pool.query('SELECT id FROM auth.session')).rowCount,0);
      assert.equal((await auth.api.signInEmail({body:{email,password:nextPassword},asResponse:true})).status,200);
    });
  } finally {
    await exec('docker',['rm','-f',inbox]).catch(()=>{});
    await pool.end(); await db.stop();
  }
});
