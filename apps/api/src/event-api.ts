import { createHash, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { PoolClient } from 'pg';
import { parseTimeWindow, utcDateTime } from './time-window.js';
import type { Pool } from 'pg';
import { ApiError, readJson } from './http-input.js';
import { tokenCodec } from './auth-tokens.js';
import { passwordHasher } from './password.js';
import type { EventMutationAccess, EventSettingsAccess } from './event-auth.js';
import { eventTermsCatalog, type EventTermsCatalog } from './event-terms.js';

type EventRow = {
  id: string;
  name: string;
  lifecycle: string;
  listed: boolean;
  guide_public: boolean;
  participation_mode: string;
  starts_at: string;
  ends_at: string;
  version: string;
  guide: Record<string, unknown>;
  settings_version: string;
  settings: Record<string, unknown>;
  terms_version: string;
  terms: Record<string, unknown>;
  checked_at: string;
  cursor_start: string;
};

type SettingsRow = {
  settings_id: string;
  event_id: string;
  version: string;
  participation_mode: string;
  settings: Record<string, unknown>;
  policy_version: string;
  terms: Record<string, unknown>;
  first_charge_at: string | null;
  checked_at: string;
};

type PrivateEventAccess = (headers: Headers, eventId: string, afterAuthorization: () => void) => Promise<string | false>;
type EventFilters = { name: string | null; venue: string | null; hostingDate: string | null };
type EventCursor = EventFilters & {
  startsAt: string;
  eventId: string;
  issuedAt: number;
  expires: number;
};
const CURSOR_LIFETIME = 30 * 60 * 1000;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const dateOnly = /^\d{4}-\d\d-\d\d$/;
const fail = (code: string, status: number, retryable = false, details?: Record<string, unknown>) => new ApiError(code, status, retryable, undefined, details);
const updateHint = { minimum_write_revision: 1, current_revision: 1, policy_path: '/v1/client-policy' };
const clientUpdateRequired = () => fail('CLIENT_UPDATE_REQUIRED', 409, false, { update_hint: updateHint });
function readClientRevision(value: string | undefined): number {
  const revision = value ?? '0';
  if (!/^(0|[1-9][0-9]*)$/.test(revision) || revision.length > 10 || Number(revision) > 2_147_483_647)
    throw fail('VALIDATION_ERROR', 422);
  return Number(revision);
}
async function lockIdempotencyKey(client: PoolClient, scope: 'EVENT' | 'GLOBAL', actorId: string, operation: string, key: string) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([scope, actorId, operation, key])]);
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function requiredString(value: unknown, min: number, max: number): string {
  if (typeof value !== 'string' || [...value].length < min || [...value].length > max)
    throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
  return value;
}

function requiredBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
  return value;
}

function timeWindow(settings: Record<string, unknown>, key: string) {
  const { start, end } = parseTimeWindow(settings[key]);
  return { starts_at: start.value, ends_at: end.value };
}

function publicContact(value: unknown) {
  if (!isRecord(value)) throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
  const contact: Record<string, string> = {};
  if (value.verified_email !== undefined)
    contact.verified_email = requiredString(value.verified_email, 1, 254);
  if (value.https_url !== undefined) {
    const url = requiredString(value.https_url, 1, 2048);
    if (!url.startsWith('https://')) throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
    contact.https_url = url;
  }
  if (!Object.keys(contact).length) throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
  return contact;
}

function validateContactInput(value: unknown): Record<string, string> {
  if (!isRecord(value) || Object.keys(value).some((name) => !['verified_email','https_url'].includes(name)))
    throw fail('VALIDATION_ERROR', 422);
  try {
    const contact = publicContact(value);
    if (contact.verified_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.verified_email)) throw fail('VALIDATION_ERROR', 422);
    if (contact.https_url) {
      const url = new URL(contact.https_url);
      if (url.protocol !== 'https:') throw fail('VALIDATION_ERROR', 422);
    }
    return contact;
  }
  catch { throw fail('VALIDATION_ERROR', 422); }
}

async function requireVerifiedContactEmails(client: import('pg').PoolClient, accountId: string, ...contacts: unknown[]) {
  const addresses = [...new Set(contacts.flatMap((contact) =>
    isRecord(contact) && typeof contact.verified_email === 'string' ? [contact.verified_email] : []))];
  for (const address of addresses) {
    const verified = await client.query(
      `SELECT id FROM public.contact_email_verifications
        WHERE account_id=$1::uuid AND email=$2::citext AND verified_at IS NOT NULL
        ORDER BY verified_at DESC LIMIT 1 FOR SHARE`, [accountId,address],
    );
    if (!verified.rowCount) throw fail('VALIDATION_ERROR', 422);
  }
}

function toGuide(row: EventRow, noindex: boolean) {
  const settings = row.settings;
  const terms = row.terms;
  const policy = {
    version: row.settings_version,
    charge_window: timeWindow(settings, 'charge_window'),
    payment_window: timeWindow(settings, 'payment_window'),
    transfer_window: timeWindow(settings, 'transfer_window'),
    transfer_enabled: requiredBoolean(settings.transfer_enabled),
    cash_refund_enabled: requiredBoolean(settings.cash_refund_enabled),
    cash_refund_window: timeWindow(settings, 'cash_refund_window'),
    cash_refund_location: requiredString(settings.cash_refund_location, 1, 200),
    cash_refund_contact: publicContact(settings.cash_refund_contact),
    expiration_at: settings.expiration_at === null ? null : utcDateTime(settings.expiration_at).value,
    expiration_terms: requiredString(settings.expiration_terms, 0, 4000),
    mobile_orders_enabled: requiredBoolean(settings.mobile_orders_enabled),
    settlement_cash_refund_window: timeWindow(settings, 'settlement_cash_refund_window'),
    settlement_cash_refund_location: requiredString(settings.settlement_cash_refund_location, 1, 200),
    settlement_cash_refund_contact: publicContact(settings.settlement_cash_refund_contact),
  };
  const guide = row.guide;
  return {
    event_id: row.id,
    name: row.name,
    description: requiredString(guide.description, 0, 2000),
    organizer_name: requiredString(guide.organizer_name, 1, 100),
    venue: requiredString(guide.venue, 1, 200),
    contact: publicContact(guide.contact),
    hosting_window: {
      starts_at: utcDateTime(row.starts_at).value,
      ends_at: utcDateTime(row.ends_at).value,
    },
    listed: row.listed,
    guide_public: row.guide_public,
    participation_mode: row.participation_mode,
    lifecycle: row.lifecycle,
    version: row.version,
    terms_version: row.terms_version,
    participation_terms: requiredString(terms.participation_terms, 1, 4000),
    noindex,
    checked_at: utcDateTime(row.checked_at).value,
    public_policy: policy,
  };
}

function featurePolicy(value: unknown) {
  if (!isRecord(value)) throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
  const names = ['amount_input', 'payment_a', 'payment_b', 'fixed_qr', 'products', 'inventory', 'orders', 'mobile_orders'];
  const result: Record<string, string> = {};
  for (const name of names) {
    const rule = value[name];
    if (rule !== 'PROHIBITED' && rule !== 'OPTIONAL' && rule !== 'REQUIRED')
      throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
    result[name] = rule;
  }
  return result;
}

function toEventSettings(row: SettingsRow) {
  const settings = row.settings;
  const terms = row.terms;
  if (row.participation_mode !== 'PUBLIC' && row.participation_mode !== 'PASSWORD')
    throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
  return {
    settings_id: row.settings_id,
    event_id: row.event_id,
    version: row.version,
    participation_mode: row.participation_mode,
    participation_terms: requiredString(terms.participation_terms, 1, 4000),
    terms_version: row.policy_version,
    charge_window: timeWindow(settings, 'charge_window'),
    payment_window: timeWindow(settings, 'payment_window'),
    transfer_window: timeWindow(settings, 'transfer_window'),
    transfer_enabled: requiredBoolean(settings.transfer_enabled),
    cash_refund_enabled: requiredBoolean(settings.cash_refund_enabled),
    cash_refund_window: timeWindow(settings, 'cash_refund_window'),
    cash_refund_location: requiredString(settings.cash_refund_location, 1, 200),
    cash_refund_contact: publicContact(settings.cash_refund_contact),
    expiration_at: settings.expiration_at === null ? null : utcDateTime(settings.expiration_at).value,
    expiration_terms: requiredString(settings.expiration_terms, 0, 4000),
    features: featurePolicy(settings.features),
    mobile_orders_enabled: requiredBoolean(settings.mobile_orders_enabled),
    first_charge_at: row.first_charge_at === null ? null : utcDateTime(row.first_charge_at).value,
    checked_at: utcDateTime(row.checked_at).value,
    settlement_cash_refund_window: timeWindow(settings, 'settlement_cash_refund_window'),
    settlement_cash_refund_location: requiredString(settings.settlement_cash_refund_location, 1, 200),
    settlement_cash_refund_contact: publicContact(settings.settlement_cash_refund_contact),
  };
}

function readCursor(
  codec: ReturnType<typeof tokenCodec>,
  value: string | undefined,
  filters: EventFilters,
  now: number,
): EventCursor {
  const cursor = codec.read('public-events-cursor-v1', value) as EventCursor | undefined;
  if (
    !cursor ||
    cursor.name !== filters.name ||
    cursor.venue !== filters.venue ||
    cursor.hostingDate !== filters.hostingDate ||
    !Number.isSafeInteger(cursor.issuedAt) ||
    cursor.issuedAt > now ||
    !Number.isSafeInteger(cursor.expires) ||
    cursor.expires <= now ||
    cursor.expires - cursor.issuedAt !== CURSOR_LIFETIME ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(cursor.startsAt) ||
    !Number.isFinite(Date.parse(cursor.startsAt)) ||
    !uuid.test(cursor.eventId)
  ) throw fail('CURSOR_INVALID', 422);
  return cursor;
}

function encodeCursor(codec: ReturnType<typeof tokenCodec>, start: string, id: string, filters: EventFilters) {
  const issuedAt = Date.now();
  return codec.sign('public-events-cursor-v1', {
    ...filters,
    startsAt: start,
    eventId: id,
    issuedAt,
    expires: issuedAt + CURSOR_LIFETIME,
  });
}

function queryPart(request: Request, codec: ReturnType<typeof tokenCodec>) {
  const params = new URL(request.url).searchParams;
  const allowed = new Set(['name', 'venue', 'hosting_date', 'cursor', 'limit']);
  for (const key of params.keys()) if (!allowed.has(key)) throw fail('VALIDATION_ERROR', 422);
  for (const key of allowed) if (params.getAll(key).length > 1) throw fail('VALIDATION_ERROR', 422);
  const name = params.get('name');
  const venue = params.get('venue');
  const hostingDate = params.get('hosting_date');
  if (name !== null && ([...name].length < 1 || [...name].length > 100))
    throw fail('VALIDATION_ERROR', 422);
  if (venue !== null && ([...venue].length < 1 || [...venue].length > 200))
    throw fail('VALIDATION_ERROR', 422);
  let dateRange: { start: string; end: string } | undefined;
  if (hostingDate !== null) {
    if (!dateOnly.test(hostingDate) || Number.isNaN(Date.parse(`${hostingDate}T00:00:00Z`)) ||
      new Date(`${hostingDate}T00:00:00Z`).toISOString().slice(0, 10) !== hostingDate)
      throw fail('VALIDATION_ERROR', 422);
    const start = new Date(`${hostingDate}T00:00:00Z`);
    start.setUTCHours(start.getUTCHours() - 9);
    const end = new Date(start.getTime() + 86400000);
    dateRange = { start: start.toISOString(), end: end.toISOString() };
  }
  const limitValue = params.get('limit') ?? '20';
  if (!/^[1-9][0-9]*$/.test(limitValue) || Number(limitValue) > 100)
    throw fail('VALIDATION_ERROR', 422);
  const filters = { name, venue, hostingDate };
  return {
    name,
    venue,
    dateRange,
    limit: Number(limitValue),
    cursor: params.has('cursor')
      ? readCursor(codec, params.get('cursor') ?? undefined, filters, Date.now())
      : undefined,
    filters,
  };
}

function validateNoQuery(request: Request) {
  if ([...new URL(request.url).searchParams.keys()].length) throw fail('VALIDATION_ERROR', 422);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
const requestHash = (method: string, eventId: string | null, operation: string, body: Record<string, unknown>) =>
  createHash('sha256').update(canonical({ method, event_id: eventId, operation, body })).digest();
const versionText = (value: unknown) => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const visibleKey = (value: string | undefined) => !!value && /^[!-~]{1,128}$/.test(value);
type ParsedUtcDateTime = ReturnType<typeof utcDateTime>;

function utcDateTimeInput(value: unknown, maxFractionDigits = 6): ParsedUtcDateTime {
  if (typeof value !== 'string' || !value.endsWith('Z'))
    throw fail('VALIDATION_ERROR', 422);
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?Z$/.exec(value);
  if (!match || (match[2] && match[2].length > maxFractionDigits)) throw fail('VALIDATION_ERROR', 422);
  try { return utcDateTime(value); }
  catch { throw fail('VALIDATION_ERROR', 422); }
}

function compareFractions(left: string, right: string): number {
  const width = Math.max(left.length, right.length);
  const a = left.padEnd(width, '0');
  const b = right.padEnd(width, '0');
  return a < b ? -1 : a > b ? 1 : 0;
}

function atOrAfter(left: ParsedUtcDateTime, right: ParsedUtcDateTime): boolean {
  return compareUtc(left, right) >= 0;
}

function compareUtc(left: ParsedUtcDateTime, right: ParsedUtcDateTime): number {
  return left.epochSeconds !== right.epochSeconds
    ? Math.sign(left.epochSeconds - right.epochSeconds)
    : compareFractions(left.fraction, right.fraction);
}

// Preserve an existing instant's spelling so a round trip through the UTC API
// does not create a new financial policy for equivalent legacy offsets or fractions.
function retainEquivalentInstant(previous: unknown, next: unknown) {
  if (typeof previous !== 'string' || typeof next !== 'string' || previous === next) return next;
  try {
    return compareUtc(utcDateTime(previous), utcDateTime(next)) === 0 ? previous : next;
  } catch {
    return next;
  }
}

function validateUpdateSettings(value: Record<string, unknown>) {
  const allowed = ['expected_version','participation_mode','participation_terms','charge_window','payment_window','transfer_window',
    'transfer_enabled','cash_refund_enabled','cash_refund_window','cash_refund_location','cash_refund_contact','expiration_at',
    'expiration_terms','features','mobile_orders_enabled','reason','participation_password_change','settlement_cash_refund_window',
    'settlement_cash_refund_location','settlement_cash_refund_contact'];
  if (Object.keys(value).length !== allowed.length || Object.keys(value).some((key) => !allowed.includes(key)))
    throw fail('VALIDATION_ERROR', 422);
  if (!versionText(value.expected_version) || !['PUBLIC','PASSWORD'].includes(value.participation_mode as string) ||
      typeof value.participation_terms !== 'string' || [...value.participation_terms].length < 1 || [...value.participation_terms].length > 4000 ||
      typeof value.transfer_enabled !== 'boolean' || typeof value.cash_refund_enabled !== 'boolean' ||
      typeof value.mobile_orders_enabled !== 'boolean' || typeof value.expiration_terms !== 'string' || [...value.expiration_terms].length > 4000 ||
      typeof value.cash_refund_location !== 'string' || !value.cash_refund_location.length || [...value.cash_refund_location].length > 200 ||
      typeof value.settlement_cash_refund_location !== 'string' || !value.settlement_cash_refund_location.length || [...value.settlement_cash_refund_location].length > 200 ||
      typeof value.reason !== 'string' || !value.reason.trim() || [...value.reason].length > 1000 ||
      !(value.expiration_at === null || typeof value.expiration_at === 'string')) throw fail('VALIDATION_ERROR', 422);
  const recordFields = ['charge_window','payment_window','transfer_window','cash_refund_window','cash_refund_contact','features',
    'participation_password_change','settlement_cash_refund_window','settlement_cash_refund_contact'];
  if (recordFields.some((key) => !isRecord(value[key]))) throw fail('VALIDATION_ERROR', 422);
  const featureNames = ['amount_input','payment_a','payment_b','fixed_qr','products','inventory','orders','mobile_orders'];
  const features = value.features as Record<string, unknown>;
  if (Object.keys(features).length !== featureNames.length || featureNames.some((key) =>
    !['PROHIBITED','OPTIONAL','REQUIRED'].includes(features[key] as string))) throw fail('VALIDATION_ERROR', 422);
  for (const key of ['charge_window','payment_window','transfer_window','cash_refund_window','settlement_cash_refund_window']) {
    const window = value[key] as Record<string, unknown>;
    if (Object.keys(window).length !== 2 || typeof window.starts_at !== 'string' || typeof window.ends_at !== 'string')
      throw fail('VALIDATION_ERROR', 422);
    try {
      const startsAt = utcDateTimeInput(window.starts_at, Number.POSITIVE_INFINITY);
      const endsAt = utcDateTimeInput(window.ends_at, Number.POSITIVE_INFINITY);
      if (atOrAfter(startsAt, endsAt)) throw fail('VALIDATION_ERROR', 422);
      value[key] = { starts_at: startsAt.value, ends_at: endsAt.value };
    }
    catch (error) { if (error instanceof ApiError && error.status === 422) throw error; throw fail('VALIDATION_ERROR', 422); }
  }
  if (value.expiration_at !== null) {
    try { value.expiration_at = utcDateTimeInput(value.expiration_at, Number.POSITIVE_INFINITY).value; }
    catch { throw fail('VALIDATION_ERROR', 422); }
  }
  for (const key of ['cash_refund_contact','settlement_cash_refund_contact']) {
    value[key] = validateContactInput(value[key]);
  }
  const change = value.participation_password_change as Record<string, unknown>;
  const passwordShape = (change.action === 'KEEP' || change.action === 'CLEAR') ? Object.keys(change).length === 1 :
    change.action === 'SET' && Object.keys(change).length === 2 && typeof change.password === 'string' && [...change.password].length >= 8 && [...change.password].length <= 64;
  if (!passwordShape) throw fail('VALIDATION_ERROR', 422);
  return value;
}

export function createEventApi(
  pool: Pool | undefined,
  privateEventAccess: PrivateEventAccess | undefined,
  cursorSecret: string,
  eventSettingsAccess?: EventSettingsAccess,
  eventMutationAccess?: EventMutationAccess,
  eventTerms: EventTermsCatalog = eventTermsCatalog,
) {
  const app = new Hono();
  const codec = tokenCodec(cursorSecret);
  const requestIds = new WeakMap<Request, string>();

  app.onError((error, c) => {
    const failure = error instanceof ApiError ? error : fail('INTERNAL_ERROR', 500, true);
    const requestId = requestIds.get(c.req.raw) ?? randomUUID();
    c.header('Cache-Control', 'no-store');
    c.header('X-FesPay-Contract-Revision', '1');
    c.header('X-FesPay-Min-Write-Revision', '1');
    return c.json({
      code: failure.code,
      message: failure.code,
      request_id: requestId,
      retryable: failure.retryable,
      ...(failure.details ?? {}),
    }, failure.status as 400);
  });

  app.get('/v1/events/terms/current', (c) => {
    requestIds.set(c.req.raw, randomUUID());
    c.header('Cache-Control', 'no-store');
    c.header('X-FesPay-Contract-Revision', '1');
    c.header('X-FesPay-Min-Write-Revision', '1');
    validateNoQuery(c.req.raw);
    const terms = eventTerms.commonEventTerms();
    if (!terms || !versionText(terms.version) || [...terms.participationTerms].length < 1 ||
      [...terms.participationTerms].length > 4000)
      throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
    return c.json({ terms_version: terms.version, participation_terms: terms.participationTerms });
  });

  app.get('/v1/events', async (c) => {
    requestIds.set(c.req.raw, randomUUID());
    c.header('Cache-Control', 'no-store');
    c.header('X-FesPay-Contract-Revision', '1');
    c.header('X-FesPay-Min-Write-Revision', '1');
    const input = queryPart(c.req.raw, codec);
    if (!pool) throw fail('DB_UNAVAILABLE', 503, true);
    let result;
    try {
      result = await pool.query<EventRow>(
      `SELECT e.id::text, e.name, e.lifecycle, e.listed, e.guide_public,
              e.participation_mode,
              to_char(e.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS starts_at,
              to_char(e.ends_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ends_at,
              e.version::text,
              e.guide, es.version::text AS settings_version, es.settings,
              ep.policy_version::text AS terms_version, ep.terms,
              to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS checked_at,
              to_char(e.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_start
         FROM public.events e
         JOIN public.event_settings es ON es.event_id=e.id
         JOIN public.event_policies ep ON ep.event_id=es.event_id AND ep.policy_version=es.policy_version
        WHERE e.guide_public=true AND e.listed=true AND e.lifecycle<>'DRAFT'
          AND ($1::text IS NULL OR e.name ILIKE ('%' || replace(replace(replace($1,'\\','\\\\'),'%','\\%'),'_','\\_') || '%') ESCAPE '\\')
          AND ($2::text IS NULL OR e.guide->>'venue' ILIKE ('%' || replace(replace(replace($2,'\\','\\\\'),'%','\\%'),'_','\\_') || '%') ESCAPE '\\')
          AND ($3::timestamptz IS NULL OR (e.starts_at < $4::timestamptz AND e.ends_at > $3::timestamptz))
          AND ($5::timestamptz IS NULL OR (e.starts_at,e.id)>($5::timestamptz,$6::uuid))
        ORDER BY e.starts_at ASC,e.id ASC LIMIT $7`,
      [input.name, input.venue, input.dateRange?.start ?? null, input.dateRange?.end ?? null,
        input.cursor?.startsAt ?? null, input.cursor?.eventId ?? null, input.limit + 1],
      );
    } catch {
      throw fail('DB_UNAVAILABLE', 503, true);
    }
    const page = result.rows.slice(0, input.limit);
    const last = page.at(-1);
    return c.json({
      items: page.map((row) => toGuide(row, false)),
      next_cursor: result.rows.length > input.limit && last
        ? encodeCursor(codec, last.cursor_start, last.id, input.filters)
        : null,
      checked_at: result.rows[0]?.checked_at ?? new Date().toISOString(),
    });
  });

  app.get('/v1/events/:event_id', async (c) => {
    requestIds.set(c.req.raw, randomUUID());
    c.header('Cache-Control', 'no-store');
    c.header('X-FesPay-Contract-Revision', '1');
    c.header('X-FesPay-Min-Write-Revision', '1');
    const eventId = c.req.param('event_id');
    if (!uuid.test(eventId)) throw fail('VALIDATION_ERROR', 422);
    if (!pool) throw fail('DB_UNAVAILABLE', 503, true);
    let result;
    try {
      result = await pool.query<EventRow & { owner_account_id: string }>(
      `SELECT e.id::text, e.owner_account_id::text, e.name, e.lifecycle, e.listed, e.guide_public,
              e.participation_mode,
              to_char(e.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS starts_at,
              to_char(e.ends_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ends_at,
              e.version::text,
              e.guide, es.version::text AS settings_version, es.settings,
              ep.policy_version::text AS terms_version, ep.terms,
              to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS checked_at,
              to_char(e.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_start
         FROM public.events e
         JOIN public.event_settings es ON es.event_id=e.id
         JOIN public.event_policies ep ON ep.event_id=es.event_id AND ep.policy_version=es.policy_version
        WHERE e.id=$1::uuid`, [eventId],
      );
    } catch {
      throw fail('DB_UNAVAILABLE', 503, true);
    }
    const row = result.rows[0];
    if (!row) throw fail('RESOURCE_NOT_FOUND', 404);
    let canRead = row.guide_public && row.lifecycle !== 'DRAFT';
    let sessionCookie: string | undefined;
    if (!canRead && privateEventAccess) {
      try {
        const access = await privateEventAccess(c.req.raw.headers, eventId, () => validateNoQuery(c.req.raw));
        canRead = typeof access === 'string';
        if (typeof access === 'string') sessionCookie = access;
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
      }
    }
    if (!canRead) throw fail('RESOURCE_NOT_FOUND', 404);
    const noindex = row.lifecycle === 'DRAFT' || !row.listed || !row.guide_public;
    if (noindex) c.header('X-Robots-Tag', 'noindex');
    if (!sessionCookie) validateNoQuery(c.req.raw);
    if (sessionCookie) c.header('Set-Cookie', sessionCookie);
    return c.json(toGuide(row, noindex));
  });

  app.get('/v1/events/:event_id/settings', async (c) => {
    requestIds.set(c.req.raw, randomUUID());
    c.header('Cache-Control', 'no-store');
    c.header('X-FesPay-Contract-Revision', '1');
    c.header('X-FesPay-Min-Write-Revision', '1');
    const eventId = c.req.param('event_id');
    if (!uuid.test(eventId)) throw fail('VALIDATION_ERROR', 422);
    if (!pool) throw fail('DB_UNAVAILABLE', 503, true);
    if (!eventSettingsAccess) throw fail('DB_UNAVAILABLE', 503, true);
    let result;
    try {
      result = await eventSettingsAccess(c.req.raw.headers, eventId, async (client) => {
        validateNoQuery(c.req.raw);
        const rows = await client.query<SettingsRow>(
          `SELECT es.id::text AS settings_id, es.event_id::text, es.version::text,
                  e.participation_mode, es.settings, ep.policy_version::text,
                  ep.terms, CASE WHEN e.first_charge_at IS NULL THEN NULL
                    ELSE to_char(e.first_charge_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS first_charge_at,
                  to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS checked_at
             FROM public.events e
             JOIN public.event_settings es ON es.event_id=e.id
             JOIN public.event_policies ep ON ep.event_id=es.event_id AND ep.policy_version=es.policy_version
            WHERE e.id=$1::uuid`,
          [eventId],
        );
        const row = rows.rows[0];
        if (!row) throw fail('RESOURCE_NOT_FOUND', 404);
        return toEventSettings(row);
      });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw fail('DB_UNAVAILABLE', 503, true);
    }
    if (!result) throw fail('AUTH_REQUIRED', 401);
    c.header('Set-Cookie', result.cookie);
    return c.json(result.value);
  });

  app.post('/v1/events', async (c) => {
    requestIds.set(c.req.raw, randomUUID());
    c.header('Cache-Control', 'no-store');
    c.header('X-FesPay-Contract-Revision', '1');
    c.header('X-FesPay-Min-Write-Revision', '1');
    validateNoQuery(c.req.raw);
    const body = await readJson(c.req.raw);
    const required = ['name','description','organizer_name','venue','contact','hosting_window','terms_version','accepted'];
    if (Object.keys(body).length !== required.length || required.some((key) => !(key in body)) ||
      typeof body.name !== 'string' || [...body.name].length < 1 || [...body.name].length > 100 ||
      typeof body.description !== 'string' || [...body.description].length > 2000 ||
      typeof body.organizer_name !== 'string' || [...body.organizer_name].length < 1 || [...body.organizer_name].length > 100 ||
      typeof body.venue !== 'string' || [...body.venue].length < 1 || [...body.venue].length > 200 ||
      !isRecord(body.contact) || !isRecord(body.hosting_window) || Object.keys(body.hosting_window).length !== 2 ||
      !versionText(body.terms_version) || body.accepted !== true)
      throw fail('VALIDATION_ERROR', 422);
    let startsAt: ParsedUtcDateTime;
    let endsAt: ParsedUtcDateTime;
    try {
      startsAt = utcDateTimeInput(body.hosting_window.starts_at);
      endsAt = utcDateTimeInput(body.hosting_window.ends_at);
      if (atOrAfter(startsAt, endsAt)) throw fail('VALIDATION_ERROR', 422);
      body.hosting_window = { starts_at: startsAt.value, ends_at: endsAt.value };
      body.contact = validateContactInput(body.contact);
    } catch (error) {
      if (error instanceof ApiError && error.status === 422) throw error;
      throw fail('VALIDATION_ERROR', 422);
    }
    if (!visibleKey(c.req.header('Idempotency-Key'))) throw fail('VALIDATION_ERROR', 422);
    const revision = readClientRevision(c.req.header('X-FesPay-Client-Revision'));
    if (!pool || !eventMutationAccess) throw fail('DB_UNAVAILABLE', 503, true);
    const hash = requestHash('POST', null, 'createEvent', body);
    const result = await eventMutationAccess.create(
      c.req.raw.headers,
      c.req.header('Origin'),
      c.req.header('X-CSRF-Token'),
      async (client, accountId, now) => {
        const key = c.req.header('Idempotency-Key')!;
        await lockIdempotencyKey(client, 'GLOBAL', accountId, 'createEvent', key);
        const prior = await client.query(
          `SELECT request_hash,status,result_resource_id,rejection_code FROM public.idempotency_keys
            WHERE scope='GLOBAL' AND actor_account_id=$1 AND event_id IS NULL AND operation='createEvent' AND key=$2
            FOR UPDATE`, [accountId,key],
        );
        if (prior.rowCount) {
          const saved = prior.rows[0];
          if (!Buffer.from(saved.request_hash).equals(hash)) throw fail('IDEMPOTENCY_CONFLICT', 409);
          if (saved.status === 'REJECTED') throw fail(saved.rejection_code ?? 'CONFLICT', 409);
          if (saved.status === 'PENDING') throw fail('REQUEST_IN_PROGRESS', 202, true);
          if (saved.status !== 'SUCCEEDED' || !saved.result_resource_id) throw fail('REQUEST_IN_PROGRESS', 202, true);
          const replay = await client.query<EventRow>(
            `SELECT e.id::text,e.name,e.lifecycle,e.listed,e.guide_public,e.participation_mode,
                    to_char(e.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS starts_at,
                    to_char(e.ends_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ends_at,
                    e.version::text,e.guide,es.version::text AS settings_version,es.settings,
                    ep.policy_version::text AS terms_version,ep.terms,
                    to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS checked_at,
                    to_char(e.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_start
               FROM public.events e JOIN public.event_settings es ON es.event_id=e.id
               JOIN public.event_policies ep ON ep.event_id=es.event_id AND ep.policy_version=es.policy_version
              WHERE e.id=$1::uuid AND ((e.lifecycle<>'DRAFT' AND e.guide_public) OR e.owner_account_id=$2::uuid)`,
            [saved.result_resource_id,accountId],
          );
          if (!replay.rowCount) throw fail('RESOURCE_NOT_FOUND', 404);
          const row = replay.rows[0]!;
          return toGuide(row, row.lifecycle === 'DRAFT' || !row.listed || !row.guide_public);
        }
        if (revision < 1) throw clientUpdateRequired();
        await requireVerifiedContactEmails(client, accountId, body.contact);
        const commonTerms = eventTerms.commonEventTerms();
        if (!commonTerms) throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
        if (!versionText(commonTerms.version) || [...commonTerms.participationTerms].length < 1 ||
          [...commonTerms.participationTerms].length > 4000)
          throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
        if (commonTerms.version !== body.terms_version)
          throw fail('TERMS_VERSION_MISMATCH', 409);
        const hostingWindow = body.hosting_window as { starts_at: string; ends_at: string };
        const contact = body.contact as Record<string, string>;
        const settings = eventTerms.initialSettings({
          hostingWindow,
          venue: body.venue as string,
          contact,
        });
        if (!settings || !isRecord(settings)) throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
        toEventSettings({
          settings_id: randomUUID(),
          event_id: randomUUID(),
          version: '1',
          participation_mode: 'PUBLIC',
          settings,
          policy_version: '1',
          terms: { participation_terms: commonTerms.participationTerms },
          first_charge_at: null,
          checked_at: new Date(now).toISOString(),
        });
        const eventId = randomUUID();
        const settingsId = randomUUID();
        await client.query(
          `INSERT INTO public.events(id,owner_account_id,name,lifecycle,listed,guide_public,guide,participation_mode,starts_at,ends_at)
           VALUES($1::uuid,$2::uuid,$3,'DRAFT',false,false,$4,'PUBLIC',$5::timestamptz,$6::timestamptz)`,
          [eventId,accountId,body.name,JSON.stringify({
            description: body.description,
            organizer_name: body.organizer_name,
            venue: body.venue,
            contact,
          }),hostingWindow.starts_at,hostingWindow.ends_at],
        );
        await client.query(
          `INSERT INTO public.event_policies(id,event_id,policy_version,terms,effective_at,created_by)
           VALUES($1::uuid,$2::uuid,$3,$4,$5,$6::uuid)`,
          [randomUUID(),eventId,'1',JSON.stringify({
            participation_terms: commonTerms.participationTerms,
            common_terms_version: commonTerms.version,
          }),new Date(now),accountId],
        );
        await client.query(
          `INSERT INTO public.event_financial_policy_versions(event_id,version,conditions,recorded_by,reason)
           VALUES($1,1,public.financial_policy_snapshot($2::jsonb),$3,'イベント作成')`,
          [eventId,JSON.stringify(settings),accountId],
        );
        await client.query(
          `INSERT INTO public.event_settings(id,event_id,policy_version,version,settings,financial_policy_version)
           VALUES($1::uuid,$2::uuid,$3,1,$4,1)`,
          [settingsId,eventId,'1',JSON.stringify(settings)],
        );
        const created = await client.query<EventRow>(
          `SELECT e.id::text,e.name,e.lifecycle,e.listed,e.guide_public,e.participation_mode,
                  to_char(e.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS starts_at,
                  to_char(e.ends_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ends_at,
                  e.version::text,e.guide,es.version::text AS settings_version,es.settings,
                  ep.policy_version::text AS terms_version,ep.terms,
                  to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS checked_at,
                  to_char(e.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_start
             FROM public.events e JOIN public.event_settings es ON es.event_id=e.id
             JOIN public.event_policies ep ON ep.event_id=es.event_id AND ep.policy_version=es.policy_version
            WHERE e.id=$1::uuid`, [eventId],
        );
        const guide = toGuide(created.rows[0]!, true);
        await client.query(
          `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status,result_kind,result_resource_id)
           VALUES($1,'GLOBAL',NULL,$2,'createEvent',$3,$4,'SUCCEEDED','EVENT',$5::uuid)`,
          [randomUUID(),accountId,key,hash,eventId],
        );
        await client.query(
          `INSERT INTO public.audit(id,event_id,actor_account_id,action,target_type,target_id,safe_changes,request_id)
           VALUES($1,$2::uuid,$3,'EVENT_CREATED','EVENT',$2::uuid,$4,$5)`,
          [randomUUID(),eventId,accountId,JSON.stringify({
            settings_version: '1', participation_terms_version: '1',
            common_terms_version: commonTerms.version, accepted_terms_version: commonTerms.version,
          }),requestIds.get(c.req.raw)],
        );
        return guide;
      },
    );
    if (!result) throw fail('AUTH_REQUIRED', 401);
    c.header('Set-Cookie', result.cookie);
    return c.json(result.value, 201);
  });

  app.patch('/v1/events/:event_id/settings', async (c) => {
    requestIds.set(c.req.raw, randomUUID());
    c.header('Cache-Control', 'no-store');
    c.header('X-FesPay-Contract-Revision', '1');
    c.header('X-FesPay-Min-Write-Revision', '1');
    const eventId = c.req.param('event_id');
    if (!uuid.test(eventId)) throw fail('VALIDATION_ERROR', 422);
    validateNoQuery(c.req.raw);
    const body = validateUpdateSettings(await readJson(c.req.raw));
    const key = c.req.header('Idempotency-Key');
    if (!visibleKey(key)) throw fail('VALIDATION_ERROR', 422);
    const revision = readClientRevision(c.req.header('X-FesPay-Client-Revision'));
    if (!pool || !eventMutationAccess) throw fail('DB_UNAVAILABLE', 503, true);
    const hash = requestHash('PATCH', eventId, 'updateEventSettings', body);
    const result = await eventMutationAccess.updateSettings(
      c.req.raw.headers, eventId, c.req.header('Origin'), c.req.header('X-CSRF-Token'),
      async (client, accountId, now, requirePrivilegedMfa) => {
        await lockIdempotencyKey(client, 'EVENT', accountId, 'updateEventSettings', key!);
        const prior = await client.query(
          `SELECT id,request_hash,status,result_resource_id,rejection_code FROM public.idempotency_keys
            WHERE scope='EVENT' AND actor_account_id=$1 AND event_id=$2::uuid AND operation='updateEventSettings' AND key=$3
            FOR UPDATE`, [accountId,eventId,key],
        );
        if (prior.rowCount) {
          const saved = prior.rows[0];
          if (!Buffer.from(saved.request_hash).equals(hash)) throw fail('IDEMPOTENCY_CONFLICT', 409);
          if (saved.status === 'REJECTED') throw fail(saved.rejection_code ?? 'CONFLICT', 409);
          if (saved.status === 'PENDING') throw fail('REQUEST_IN_PROGRESS', 202, true);
          if (saved.status !== 'SUCCEEDED' || !saved.result_resource_id) throw fail('REQUEST_IN_PROGRESS', 202, true);
          const current = await client.query<SettingsRow>(
            `SELECT es.id::text AS settings_id,es.event_id::text,es.version::text,e.participation_mode,es.settings,
                    ep.policy_version::text,ep.terms,CASE WHEN e.first_charge_at IS NULL THEN NULL ELSE to_char(e.first_charge_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS first_charge_at,
                    to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS checked_at
               FROM public.events e JOIN public.event_settings es ON es.event_id=e.id
               JOIN public.event_policies ep ON ep.event_id=es.event_id AND ep.policy_version=es.policy_version
              WHERE e.id=$1::uuid AND es.id=$2::uuid`, [eventId,saved.result_resource_id]);
          if (!current.rowCount) throw fail('RESOURCE_NOT_FOUND', 404);
          return toEventSettings(current.rows[0]);
        }
        if (revision < 1) throw clientUpdateRequired();
        requirePrivilegedMfa();
        const current = await client.query<SettingsRow & { first_charge_at: string | null; owner_account_id: string }>(
          `SELECT es.id::text AS settings_id,es.event_id::text,es.version::text,e.participation_mode,es.settings,
                  ep.policy_version::text,ep.terms,e.owner_account_id::text,
                  CASE WHEN e.first_charge_at IS NULL THEN NULL ELSE to_char(e.first_charge_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS first_charge_at,
                  to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS checked_at
             FROM public.events e JOIN public.event_settings es ON es.event_id=e.id
             JOIN public.event_policies ep ON ep.event_id=es.event_id AND ep.policy_version=es.policy_version
            WHERE e.id=$1::uuid FOR UPDATE OF e,es`, [eventId]);
        if (!current.rowCount) throw fail('RESOURCE_NOT_FOUND', 404);
        const row = current.rows[0];
        if (row.version !== body.expected_version) throw fail('VERSION_CONFLICT', 409);
        const passwordChange = body.participation_password_change as Record<string, unknown>;
        const allowedPasswordAction = row.participation_mode === 'PUBLIC'
          ? body.participation_mode === 'PUBLIC' ? ['KEEP','CLEAR'].includes(passwordChange.action as string) : passwordChange.action === 'SET'
          : body.participation_mode === 'PUBLIC' ? passwordChange.action === 'CLEAR' : ['KEEP','SET'].includes(passwordChange.action as string);
        if (!allowedPasswordAction)
          throw fail('VALIDATION_ERROR', 422);
        await requireVerifiedContactEmails(client, accountId, body.cash_refund_contact, body.settlement_cash_refund_contact);
        const old = row.settings;
        const firstCharge = row.first_charge_at !== null;
        const protectedWindows = ['charge_window','payment_window','transfer_window','cash_refund_window','settlement_cash_refund_window'];
        const shortened = firstCharge && protectedWindows.some((name) => {
          const before = old[name];
          const after = body[name] as Record<string, unknown>;
          if (!isRecord(before) || typeof before.starts_at !== 'string' || typeof before.ends_at !== 'string')
            throw fail('DB_UNAVAILABLE', 503, true);
          return compareUtc(utcDateTime(after.starts_at), utcDateTime(before.starts_at)) > 0 ||
            compareUtc(utcDateTime(after.ends_at), utcDateTime(before.ends_at)) < 0;
        });
        if (firstCharge && ((old.cash_refund_enabled === true && body.cash_refund_enabled === false) ||
          shortened ||
          (body.expiration_at !== null && (old.expiration_at === null || typeof old.expiration_at !== 'string' ||
            compareUtc(utcDateTime(old.expiration_at), utcDateTime(body.expiration_at)) > 0))))
          throw fail('PROTECTED_POLICY_CHANGE', 409);
        const features = body.features as Record<string, unknown>;
        if ((features.products === 'PROHIBITED' && features.inventory === 'REQUIRED') ||
          (features.mobile_orders === 'REQUIRED' && body.mobile_orders_enabled !== true) ||
          (body.mobile_orders_enabled === true && ['products','orders','mobile_orders'].some((name) => features[name] === 'PROHIBITED')))
          throw fail('VALIDATION_ERROR', 422);
        const paymentWindow = body.payment_window as Record<string, unknown>;
        const transferWindow = body.transfer_window as Record<string, unknown>;
        if (compareUtc(utcDateTime(transferWindow.ends_at), utcDateTime(paymentWindow.ends_at)) > 0)
          throw fail('VALIDATION_ERROR', 422);
        const expirationAt = body.expiration_at;
        const refundWindow = body.cash_refund_window as Record<string, unknown>;
        if (expirationAt !== null && (compareUtc(utcDateTime(expirationAt), utcDateTime(refundWindow.ends_at)) < 0 ||
          !(body.expiration_terms as string).trim())) throw fail('VALIDATION_ERROR', 422);
        const shops = await client.query<{ id: string; features: Record<string, unknown> }>(
          `SELECT id::text,features FROM public.shops WHERE event_id=$1::uuid AND status<>'ARCHIVED' ORDER BY id FOR UPDATE`, [eventId]);
        const featureConflicts: Array<{ shop_id: string; feature: string; required_action: string; fields: string[] }> = [];
        for (const shop of shops.rows) {
          for (const [name, rule] of Object.entries(features)) {
            if (rule === 'PROHIBITED' && shop.features[name] === true)
              featureConflicts.push({ shop_id: shop.id, feature: name, required_action: 'DISABLE_SHOP_FEATURE', fields: [`/features/${name}`] });
            if (rule === 'REQUIRED' && shop.features[name] !== true)
              featureConflicts.push({ shop_id: shop.id, feature: name, required_action: 'ENABLE_SHOP_FEATURE', fields: [`/features/${name}`] });
          }
          if (shop.features.mobile_orders === true && body.mobile_orders_enabled !== true) {
            const blockingPolicies = ['products','orders','mobile_orders'].filter((name) => features[name] === 'PROHIBITED');
            if (blockingPolicies.length && features.mobile_orders !== 'PROHIBITED') {
              featureConflicts.push({ shop_id: shop.id, feature: 'mobile_orders', required_action: 'DISABLE_SHOP_FEATURE',
                fields: blockingPolicies.map((name) => `/features/${name}`) });
            } else if (!blockingPolicies.length) {
              featureConflicts.push({ shop_id: shop.id, feature: 'mobile_orders', required_action: 'ENABLE_EVENT_MOBILE_ORDERS', fields: ['/mobile_orders_enabled'] });
            }
          }
        }
        if (featureConflicts.length) throw fail('FEATURE_DEPENDENCY', 422, false, { feature_conflicts: featureConflicts });
        let passwordRef: string | null = null;
        const existingPass = await client.query<{ participation_password_ref: string | null }>(
          'SELECT participation_password_ref FROM public.event_settings WHERE event_id=$1::uuid', [eventId]);
        if (passwordChange.action === 'KEEP') {
          if (row.participation_mode === 'PASSWORD' && !existingPass.rows[0]?.participation_password_ref) throw fail('INVALID_STATE', 409);
          passwordRef = existingPass.rows[0]?.participation_password_ref ?? null;
        } else if (passwordChange.action === 'SET') {
          passwordRef = await passwordHasher.hash(passwordChange.password as string);
        }
        const nextSettings: Record<string, unknown> = {
          ...old,
          transfer_enabled: body.transfer_enabled,
          cash_refund_enabled: body.cash_refund_enabled,
          cash_refund_location: body.cash_refund_location,
          cash_refund_contact: body.cash_refund_contact,
          expiration_at: retainEquivalentInstant(old.expiration_at, body.expiration_at),
          expiration_terms: body.expiration_terms,
          features: body.features,
          mobile_orders_enabled: body.mobile_orders_enabled,
          settlement_cash_refund_location: body.settlement_cash_refund_location,
          settlement_cash_refund_contact: body.settlement_cash_refund_contact,
        };
        for (const name of protectedWindows) {
          const previous = old[name];
          const next = body[name] as Record<string, unknown>;
          nextSettings[name] = isRecord(previous) ? {
            starts_at: retainEquivalentInstant(previous.starts_at, next.starts_at),
            ends_at: retainEquivalentInstant(previous.ends_at, next.ends_at),
          } : next;
        }
        const oldTerms = requiredString(row.terms.participation_terms, 1, 4000);
        const termsChanged = oldTerms !== body.participation_terms;
        let policyVersion = row.policy_version;
        if (termsChanged) {
          policyVersion = (BigInt(policyVersion) + 1n).toString();
          await client.query(
            'INSERT INTO public.event_policies(id,event_id,policy_version,terms,effective_at,created_by) VALUES($1,$2::uuid,$3,$4,$5,$6)',
            [randomUUID(),eventId,policyVersion,JSON.stringify({ participation_terms: body.participation_terms }),new Date(now),accountId]);
        }
        await client.query(
          `WITH new_policy AS (
             INSERT INTO public.event_financial_policy_versions(event_id,version,conditions,recorded_by,reason)
             SELECT es.event_id,coalesce(es.financial_policy_version,0)+1,public.financial_policy_snapshot($3::jsonb),$7,$8
               FROM public.event_settings es
              WHERE es.event_id=$1 AND (es.financial_policy_version IS NULL OR
                    public.financial_policy_snapshot(es.settings) IS DISTINCT FROM public.financial_policy_snapshot($3::jsonb))
             RETURNING version
           )
           UPDATE public.event_settings SET policy_version=$2,settings=$3::jsonb,participation_password_ref=$4,
                  financial_policy_version=coalesce((SELECT version FROM new_policy),financial_policy_version),
                  version=version+1,updated_at=$5 WHERE event_id=$1::uuid AND version=$6::bigint`,
          [eventId,policyVersion,JSON.stringify(nextSettings),passwordRef,new Date(now),body.expected_version,accountId,body.reason]);
        await client.query('UPDATE public.events SET participation_mode=$2,updated_at=$3 WHERE id=$1::uuid',
          [eventId,body.participation_mode,new Date(now)]);
        const updated = await client.query<SettingsRow>(
          `SELECT es.id::text AS settings_id,es.event_id::text,es.version::text,e.participation_mode,es.settings,
                  ep.policy_version::text,ep.terms,CASE WHEN e.first_charge_at IS NULL THEN NULL ELSE to_char(e.first_charge_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS first_charge_at,
                  to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS checked_at
             FROM public.events e JOIN public.event_settings es ON es.event_id=e.id
             JOIN public.event_policies ep ON ep.event_id=es.event_id AND ep.policy_version=es.policy_version WHERE e.id=$1::uuid`,[eventId]);
        const response = toEventSettings(updated.rows[0]);
        const idemId = randomUUID();
        await client.query(
          `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status,result_kind,result_resource_id)
          VALUES($1,'EVENT',$2::uuid,$3,'updateEventSettings',$4,$5,'SUCCEEDED','EVENT_SETTINGS',$6::uuid)`,
          [idemId,eventId,accountId,key,hash,response.settings_id]);
        await client.query(
          `INSERT INTO public.audit(id,event_id,actor_account_id,action,target_type,target_id,reason,safe_changes,request_id)
           VALUES($1,$2::uuid,$3,'EVENT_SETTINGS_UPDATED','EVENT_SETTINGS',$4::uuid,$5,$6,$7)`,
          [randomUUID(),eventId,accountId,row.settings_id,body.reason,JSON.stringify({ version: response.version, terms_version: response.terms_version }),requestIds.get(c.req.raw)]);
        return response;
      },
    );
    if (!result) throw fail('AUTH_REQUIRED', 401);
    c.header('Set-Cookie', result.cookie);
    return c.json(result.value);
  });

  return app;
}
