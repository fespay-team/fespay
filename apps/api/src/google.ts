import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { keyed, parse, attempt } from './auth-db.js';
import type { Config } from './config.js';
import { ApiError } from './http-input.js';
import { newPassword } from './email-registration.js';
import { passwordHasher } from './password.js';
import { listIdentities } from './identity-list.js';
import { issueSession } from './login.js';
import { markReauthenticated, requireRecent } from './mfa.js';
import type { Actor } from './session-api.js';

// Only routes that can resume authentication are valid callback destinations.
const returnPaths = [
  '/',
  '/account',
  '/account/identities',
  '/account/security',
  '/login',
  '/events',
];
export const startInput = z.strictObject({
  intent: z.enum(['LOGIN', 'REAUTHENTICATE', 'LINK']),
  return_path: z.enum(returnPaths as [string, ...string[]]),
});
const unavailable = () => new ApiError('AUTH_FLOW_UNAVAILABLE', 404);
const invalid = () => new ApiError('AUTH_INVALID', 401);
const conflict = () => new ApiError('IDENTITY_ALREADY_LINKED', 409);
const redirectUri = (config: Config) => config.origin + '/v1/auth/google/callback';
const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
export function googleExchange(
  config: Config,
  fetchToken: typeof fetch = fetch,
  keys: JWTVerifyGetKey = googleKeys,
) {
  return async (code: string, state: string) => {
    let response: Response;
    try {
      response = await fetchToken('https://oauth2.googleapis.com/token', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: config.googleClientId!,
          client_secret: config.googleClientSecret!,
          redirect_uri: redirectUri(config),
          code,
          code_verifier: keyed(config.secret, 'google-pkce', state),
        }),
      });
    } catch {
      throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
    }
    if (response.status >= 500 || response.status === 429)
      throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
    if (!response.ok) throw invalid();
    try {
      const { id_token } = await response.json();
      const { payload } = await jwtVerify(id_token, keys, {
        algorithms: ['RS256'],
        issuer: ['https://accounts.google.com', 'accounts.google.com'],
        audience: config.googleClientId,
        requiredClaims: ['sub', 'iat', 'exp', 'nonce'],
        maxTokenAge: '10m',
      });
      if (
        payload.nonce !== keyed(config.secret, 'google-nonce', state) ||
        (payload.azp !== undefined && payload.azp !== config.googleClientId) ||
        (Array.isArray(payload.aud) && payload.aud.length > 1 && !payload.azp) ||
        payload.email_verified !== true ||
        !z.email().max(254).safeParse(payload.email).success ||
        typeof payload.sub !== 'string' ||
        !payload.sub ||
        payload.sub.length > 255
      )
        throw invalid();
      const name = typeof payload.name === 'string' ? payload.name.trim() : '';
      return {
        sub: payload.sub,
        email: (payload.email as string).toLowerCase(),
        name: [...name.replace(/[\x00-\x1f\x7f]/g, '')].slice(0, 40).join('') || 'FesPay',
      };
    } catch {
      throw invalid();
    }
  };
}
export function callbackParams(request: Request) {
  const params = new URL(request.url).searchParams;
  const bad = () => new ApiError('OAUTH_RESPONSE_INVALID', 422);
  if (params.size > 32) throw bad();
  for (const [k, v] of params)
    if (!k || v.length > 2048 || params.getAll(k).length !== 1) throw bad();
  const state = params.get('state'),
    code = params.get('code');
  if (
    !state ||
    !/^[A-Za-z0-9_-]{43}$/.test(state) ||
    params.has('code') === params.has('error') ||
    (params.has('code') && !code) ||
    (params.has('error') && (!params.get('error') || params.get('error')!.length > 100))
  )
    throw bad();
  return { state, code };
}
export async function startGoogle(
  db: PoolClient,
  config: Config,
  input: z.infer<typeof startInput>,
  binding: string,
  actor?: Actor,
) {
  if (!config.googleClientId || !config.googleClientSecret)
    throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
  if (input.intent !== 'LOGIN' && !actor) throw invalid();
  if (input.intent === 'LINK') requireRecent(actor!);
  await db.query('DELETE FROM auth.google_flows WHERE expires_at<=clock_timestamp()');
  const limited = await attempt(db, 'google:' + binding, 20, 600000, 0);
  if (limited) return limited;
  const state = randomBytes(32).toString('base64url');
  const flow = (
    await db.query(
      `INSERT INTO auth.google_flows(id,state_hash,intent,binding,account_id,session_ref,return_path,expires_at)
    VALUES(gen_random_uuid(),$1,$2,$3,$4,$5,$6,clock_timestamp()+interval '10 minutes') RETURNING id,expires_at`,
      [
        keyed(config.secret, 'google-state', state),
        input.intent,
        binding,
        actor?.accountId ?? null,
        actor?.privateId ?? null,
        input.return_path,
      ],
    )
  ).rows[0];
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: config.googleClientId,
    redirect_uri: redirectUri(config),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce: keyed(config.secret, 'google-nonce', state),
    code_challenge: createHash('sha256')
      .update(keyed(config.secret, 'google-pkce', state))
      .digest('base64url'),
    code_challenge_method: 'S256',
    ...(input.intent !== 'LOGIN' && { prompt: 'select_account', max_age: '0' }),
  }).toString();
  return {
    flow_id: flow.id,
    expires_at: flow.expires_at.toISOString(),
    authorization_url: url.href,
  };
}
export async function claimGoogle(db: PoolClient, secret: string, state: string, binding: string) {
  const row = (
    await db.query(
      `UPDATE auth.google_flows SET phase='CLAIMED' WHERE state_hash=$1 AND binding=$2 AND phase='STARTED'
    AND expires_at>clock_timestamp() AND NOT EXISTS(SELECT 1 FROM auth.preauth_retirements WHERE binding=$2) RETURNING id,intent,return_path`,
      [keyed(secret, 'google-state', state), binding],
    )
  ).rows[0];
  if (!row) throw unavailable();
  return row;
}
type Profile = Awaited<ReturnType<ReturnType<typeof googleExchange>>>;
async function googleIdentity(db: PoolClient, sub: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,14))', [sub]);
  return (
    await db.query(
      `SELECT "userId" FROM auth.account WHERE "providerId"='google' AND "accountId"=$1`,
      [sub],
    )
  ).rows[0];
}
async function createGoogleUser(db: PoolClient, p: Profile) {
  // Share the exact registration lock with the email adapter.
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,13))', [p.email]);
  if (
    (
      await db.query(
        'SELECT 1 FROM auth."user" WHERE lower(email)=$1 UNION ALL SELECT 1 FROM public.account_profiles WHERE email=$1',
        [p.email],
      )
    ).rowCount
  )
    throw invalid();
  const user = randomUUID(),
    account = randomUUID();
  await db.query('INSERT INTO auth."user"(id,email,"emailVerified",name) VALUES($1,$2,true,$3)', [
    user,
    p.email,
    p.name,
  ]);
  await db.query(
    `INSERT INTO auth.account(id,"accountId","providerId","userId","updatedAt") VALUES(gen_random_uuid(),$1,'google',$2,clock_timestamp())`,
    [p.sub, user],
  );
  await db.query('INSERT INTO public.accounts(id,auth_user_ref) VALUES($1,$2)', [account, user]);
  await db.query(
    'INSERT INTO public.account_profiles(id,account_id,email,email_verified_at,display_name) VALUES(gen_random_uuid(),$1,$2,clock_timestamp(),$3)',
    [account, p.email, p.name],
  );
  return account;
}
export async function finishGoogle(
  db: PoolClient,
  config: Config,
  id: string,
  binding: string,
  p: Profile,
  actor?: Actor,
) {
  const flow = (
    await db.query(
      `SELECT * FROM auth.google_flows WHERE id=$1 AND binding=$2 AND phase='CLAIMED' AND expires_at>clock_timestamp() FOR UPDATE`,
      [id, binding],
    )
  ).rows[0];
  if (
    !flow ||
    (flow.session_ref ?? null) !== (actor?.privateId ?? null) ||
    (actor && actor.account.status !== 'ACTIVE')
  )
    throw unavailable();
  const identity = await googleIdentity(db, p.sub);
  if (flow.intent === 'LOGIN') {
    const account = identity
      ? (await db.query('SELECT id FROM public.accounts WHERE auth_user_ref=$1', [identity.userId]))
          .rows[0]?.id
      : await createGoogleUser(db, p);
    if (!account) throw invalid();
    await db.query('DELETE FROM auth.google_flows WHERE id=$1', [id]);
    return {
      location: flow.return_path,
      cookies: (await issueSession(db, config.secret, account, binding)).cookies,
    };
  }
  if (flow.intent === 'REAUTHENTICATE' && identity?.userId !== actor?.userId) throw invalid();
  await db.query(
    `UPDATE auth.google_flows SET phase='VERIFIED',verified_sub=$2,expires_at=clock_timestamp()+interval '5 minutes' WHERE id=$1`,
    [id, p.sub],
  );
  return { location: flow.return_path, cookies: [] as string[] };
}
export async function verifiedGoogle(
  db: PoolClient,
  actor: Actor,
  id: string,
  intent?: 'LINK' | 'REAUTHENTICATE',
) {
  const flow = (
    await db.query(
      `SELECT id,intent,expires_at,verified_sub FROM auth.google_flows WHERE id=$1 AND account_id=$2 AND session_ref=$3
    AND phase='VERIFIED' AND expires_at>clock_timestamp() AND ($4::text IS NULL OR intent=$4) FOR UPDATE`,
      [id, actor.accountId, actor.privateId, intent ?? null],
    )
  ).rows[0];
  if (!flow) throw unavailable();
  if (intent) await db.query('DELETE FROM auth.google_flows WHERE id=$1', [id]);
  return flow;
}
export async function reauthGoogle(db: PoolClient, actor: Actor, body: unknown) {
  const { verified_flow_id } = parse(z.strictObject({ verified_flow_id: z.uuid() }), body);
  const flow = await verifiedGoogle(db, actor, verified_flow_id, 'REAUTHENTICATE');
  if ((await googleIdentity(db, flow.verified_sub))?.userId !== actor.userId) return invalid();
  return markReauthenticated(db, actor, 'GOOGLE');
}
export async function linkIdentity(db: PoolClient, actor: Actor, body: unknown) {
  const input = parse(
    z.discriminatedUnion('provider', [
      z.strictObject({
        provider: z.literal('GOOGLE'),
        verified_flow_id: z.uuid(),
        confirmed: z.literal(true),
      }),
      z.strictObject({
        provider: z.literal('EMAIL_PASSWORD'),
        new_password: newPassword,
        confirmed: z.literal(true),
      }),
    ]),
    body,
  );
  requireRecent(actor, input.provider === 'EMAIL_PASSWORD' ? 'GOOGLE' : undefined);
  const list = await listIdentities(db, actor.userId, actor.now);
  if (list.items.some((x) => x.provider === input.provider)) return conflict();
  if (input.provider === 'GOOGLE') {
    const flow = await verifiedGoogle(db, actor, input.verified_flow_id, 'LINK');
    if (await googleIdentity(db, flow.verified_sub)) return conflict();
    await db.query(
      `INSERT INTO auth.account(id,"providerId","accountId","userId","updatedAt") VALUES(gen_random_uuid(),'google',$1,$2,clock_timestamp())`,
      [flow.verified_sub, actor.userId],
    );
  } else {
    if (!actor.account.email_verified) throw new ApiError('FORBIDDEN', 403);
    await db.query(
      `INSERT INTO auth.account(id,"providerId","accountId","userId",password,"updatedAt") VALUES(gen_random_uuid(),'credential',$1,$1,$2,clock_timestamp())`,
      [actor.userId, await passwordHasher.hash(input.new_password)],
    );
  }
  return listIdentities(db, actor.userId, actor.now);
}
export const reasonInput = z.string().min(1).max(1000).regex(/\S/);
export async function unlinkIdentity(db: PoolClient, actor: Actor, id: string, body: unknown) {
  parse(z.strictObject({ reason: reasonInput }), body);
  requireRecent(actor);
  const { items } = await listIdentities(db, actor.userId, actor.now);
  if (!items.some((x) => x.identity_id === id)) throw new ApiError('RESOURCE_NOT_FOUND', 404);
  if (items.length === 1) throw new ApiError('LAST_IDENTITY', 409);
  await db.query('DELETE FROM auth.account WHERE "userId"=$1 AND "fespayIdentityId"=$2', [
    actor.userId,
    id,
  ]);
  await db.query(
    'UPDATE public.auth_contexts SET reauthenticated_at=NULL,reauthentication_method=NULL WHERE account_id=$1',
    [actor.accountId],
  );
  return listIdentities(db, actor.userId, actor.now);
}
