import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { Pool } from 'pg';
import { ApiError } from './http-input.js';
import { tokenCodec } from './auth-tokens.js';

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
const fail = (code: string, status: number, retryable = false) => new ApiError(code, status, retryable);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function requiredString(value: unknown, min: number, max: number): string {
  if (typeof value !== 'string' || [...value].length < min || [...value].length > max)
    throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
  return value;
}

type ParsedUtcDateTime = { value: string; epochSeconds: number; fraction: string };

function utcDateTime(value: unknown): ParsedUtcDateTime {
  if (typeof value !== 'string') throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
  const match = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, fractionText, offset] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const maxDay = monthDays[month - 1] ?? 0;
  if (year === 0 || day < 1 || day > maxDay || hour > 23 || minute > 59 || second > 59)
    throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
  let offsetMinutes = 0;
  if (offset !== 'Z' && offset !== 'z') {
    const offsetHour = Number(offset.slice(1, 3));
    const offsetMinute = Number(offset.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
    const sign = offset[0] === '+' ? 1 : -1;
    offsetMinutes = sign * (offsetHour * 60 + offsetMinute);
  }
  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, 0);
  const utcMilliseconds = local.getTime() - offsetMinutes * 60_000;
  const utcDate = new Date(utcMilliseconds);
  const utcYear = utcDate.getUTCFullYear();
  if (!Number.isFinite(utcMilliseconds) || Number.isNaN(utcDate.getTime()) || utcYear < 1 || utcYear > 9999)
    throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
  const fraction = fractionText ?? '';
  return {
    value: `${utcDate.toISOString().slice(0, 19)}${fraction ? `.${fraction}` : ''}Z`,
    epochSeconds: Math.floor(utcMilliseconds / 1000),
    fraction: fraction.replace(/0+$/, ''),
  };
}

function compareFractions(left: string, right: string): number {
  const width = Math.max(left.length, right.length);
  const a = left.padEnd(width, '0');
  const b = right.padEnd(width, '0');
  return a < b ? -1 : a > b ? 1 : 0;
}

function atOrAfter(left: ParsedUtcDateTime, right: ParsedUtcDateTime): boolean {
  return left.epochSeconds > right.epochSeconds ||
    (left.epochSeconds === right.epochSeconds && compareFractions(left.fraction, right.fraction) >= 0);
}

function requiredBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
  return value;
}

function timeWindow(settings: Record<string, unknown>, key: string) {
  const value = settings[key];
  if (!isRecord(value))
    throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
  const startsAt = utcDateTime(value.starts_at);
  const endsAt = utcDateTime(value.ends_at);
  if (atOrAfter(startsAt, endsAt)) throw fail('DEPENDENCY_UNAVAILABLE', 503, true);
  return { starts_at: startsAt.value, ends_at: endsAt.value };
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

export function createEventApi(pool: Pool | undefined, privateEventAccess: PrivateEventAccess | undefined, cursorSecret: string) {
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
    }, failure.status as 400);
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

  return app;
}
