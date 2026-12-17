import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { PoolClient } from 'pg';
import { validCsrf } from './auth-tokens.js';
import { clientRevisions } from './client-policy.js';
import { ApiError, readJson } from './http-input.js';
import type { Actor } from './session-api.js';

const eventUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const invalidInput = () => new ApiError('VALIDATION_ERROR', 422);
const forbidden = () => new ApiError('FORBIDDEN', 403);
const notFound = () => new ApiError('RESOURCE_NOT_FOUND', 404);

export function createQrTokenApi(options: {
  withActor: <T>(headers: Headers, action: (client: PoolClient, actor: Actor) => Promise<T>) => Promise<T | null>;
  codec: Parameters<typeof validCsrf>[0];
  checkWriteHeaders: (headers: Headers) => number;
  sessionCookie: (headers: Headers, actor: Actor) => string;
  requestId: (request: Request) => string;
  response: (data: unknown, cookies: string[], status: number) => Response;
}) {
  const router = new Hono();

  router.post('/v1/qr-tokens', async (c) => {
    const request = c.req.raw;
    const body = await readJson(request);
    if (new URL(request.url).search ||
      Object.keys(body).length !== 2 ||
      body.purpose !== 'RECEPTION_IDENTITY' ||
      typeof body.event_id !== 'string' || !eventUuid.test(body.event_id)) {
      throw invalidInput();
    }
    const eventId = body.event_id.toLowerCase();
    const revision = options.checkWriteHeaders(request.headers);
    const result = await options.withActor(request.headers, async (client, actor) => {
      if (!validCsrf(options.codec, request.headers.get('X-CSRF-Token'), 'session:' + actor.privateId, actor.now))
        throw new ApiError('CSRF_INVALID', 403);
      if (revision < clientRevisions.minimum_write_revision) throw new ApiError('CLIENT_UPDATE_REQUIRED', 409);
      if (actor.account.status !== 'ACTIVE') throw forbidden();

      const event = (await client.query(
        'SELECT owner_account_id,lifecycle,guide_public FROM public.events WHERE id=$1 FOR SHARE',
        [eventId],
      )).rows[0];
      if (!event) throw notFound();
      const membership = (await client.query(
        'SELECT status FROM public.memberships WHERE event_id=$1 AND account_id=$2 FOR SHARE',
        [eventId, actor.accountId],
      )).rows[0];
      const publicGuide = event.guide_public && event.lifecycle !== 'DRAFT';
      if (!publicGuide && event.owner_account_id !== actor.accountId && membership?.status !== 'ACTIVE')
        throw notFound();
      if (membership?.status !== 'ACTIVE') throw forbidden();
      if (event.lifecycle === 'DRAFT' || event.lifecycle === 'COMPLETED')
        throw new ApiError('INVALID_STATE', 409);

      const id = randomUUID();
      const token = randomBytes(32).toString('base64url');
      const hash = createHash('sha256').update(token, 'utf8').digest();
      const issued = (await client.query<{ expires_at: Date }>(
        `INSERT INTO public.tokens(id,event_id,subject_account_id,purpose,token_hash,expires_at)
         VALUES($1,$2,$3,'RECEPTION',$4,clock_timestamp() + interval '60 seconds')
         RETURNING expires_at`,
        [id, eventId, actor.accountId, hash],
      )).rows[0];
      if (!issued) throw new ApiError('DB_UNAVAILABLE', 503, true);
      await client.query(
        `INSERT INTO public.audit(id,event_id,actor_account_id,action,target_type,target_id,request_id)
         VALUES($1,$2,$3,'RECEPTION_QR_ISSUED','TOKEN',$4,$5)`,
        [randomUUID(), eventId, actor.accountId, id, options.requestId(request)],
      );
      return {
        data: { event_id: eventId, purpose: 'RECEPTION_IDENTITY', token, expires_at: issued.expires_at.toISOString() },
        cookie: options.sessionCookie(request.headers, actor),
      };
    });
    if (!result) throw new ApiError('AUTH_REQUIRED', 401);
    return options.response(result.data, [result.cookie], 201);
  });

  return router;
}
