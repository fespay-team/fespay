import { ManagementReadError } from './adapter';
import type { Charge, ChargeAdapter, ChargeBody, ChargeOperation, ChargeResult, ChargeTransaction, ParticipantPreview } from './chargeContracts';
import { hasCashPermission, validChargeAmount, validChargeVersion, type ChargeAccess } from './chargeModel';
import { checkedAt, events, suspensions } from './fixtures';
import type { EventGuide, Suspension, TimeWindow } from './contracts';

export const chargeScenarios = [
  ['normal', '通常の成立'], ['pending', '202 → fixture内の遅延成立'], ['lost-response', 'COMMIT後の応答切断'],
  ['unknown', '送信前切断 → UNKNOWN'], ['rate-limited', '送信429 / 30秒'], ['read-rate-limited', '読取429 / 30秒'],
  ['read-short-rate-limited', '読取429 / 5秒'], ['late-rate-limited', '10秒未応答 → 照会429/30秒 → 遅延POST429/5秒'],
  ['conflict', '確定前の版競合'], ['closed', '受付期間外'], ['forbidden', '現在権限の拒否'],
  ['mfa-required', '業務MFA不足'], ['update-required', '新規操作の画面更新要求'], ['read-error', '照会503'],
  ['offline', 'オフライン'], ['auth-required', 'session失効'],
] as const;
export type ChargeScenario = typeof chargeScenarios[number][0];
const fail = (status: number, code: string, message: string, retryAfter?: string) => new ManagementReadError(status,
  { code, message, request_id: 'management-charge-fixture', retryable: status >= 500 || [202, 429].includes(status),
    ...(code === 'CLIENT_UPDATE_REQUIRED' ? { update_hint: { minimum_write_revision: 2, current_revision: 2, policy_path: '/v1/client-policy' } } : {}) }, retryAfter);
type RequestRecord = { hash: string; eventId: string; operation: ChargeOperation; chargeId?: string; status: 'PENDING' | 'SUCCEEDED' | 'REJECTED'; rejection?: ManagementReadError; commit?: () => Promise<void>; processing?: Promise<void> };
type TokenRecord = { eventId: string; purpose: string; subject: ParticipantPreview; expiresAt: number; consumed: boolean };
const hash = async (value: unknown) => {
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, item]) => [k, canonical(item)])) : v;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(canonical(value))));
  return [...new Uint8Array(bytes)].map(n => n.toString(16).padStart(2, '0')).join('');
};
/** Synthetic server boundary; no HTTP, real authentication, database, or real cash.
 * Its clock starts inside the existing demo event window. Fault switches never reset records.
 * Result GETs only read records. The separately scheduled fixture worker resolves pending POSTs.
 */
export function createChargeFixture(access: () => ChargeAccess, options: {
  now?: () => number; window?: (eventId: string) => Promise<TimeWindow>; autoSettle?: boolean;
  event?: (eventId: string) => EventGuide | Promise<EventGuide>;
} = {}) {
  const clockStart = performance.now();
  let clockOffset = 0, disposed = false;
  const now = () => (options.now ? options.now() : Date.parse(checkedAt) + performance.now() - clockStart) + clockOffset;
  let scenario: ChargeScenario = 'normal';
  let currentSuspensions: readonly Suspension[] = structuredClone(suspensions);
  const requests = new Map<string, RequestRecord>(), charges = new Map<string, Charge>(), tokens = new Map<string, TokenRecord>();
  const transactions = new Map<string, ChargeTransaction>(), balances = new Map<string, bigint>();
  const usedFaults = new Set<string>(), workers = new Set<ReturnType<typeof setTimeout>>();
  const cursors = new Map<string, { actor: string; event: string; offset: number }>();
  let writes = 0, resultReads = 0, resourceReads = 0;
  const time = () => new Date(now()).toISOString();
  const principal = (eventId: string, mutation = false, current = false, transport = true) => {
    const a = access();
    if (!a.authenticated) throw fail(401, 'AUTH_REQUIRED', '同じ担当者でログインしてください。');
    if (transport && !a.online) throw new TypeError('fixture offline');
    if (scenario === 'forbidden' || (!hasCashPermission(a.authority, eventId, 'CHARGE') && !hasCashPermission(a.authority, eventId, 'CORRECT_CASH'))) throw fail(403, 'FORBIDDEN', '現在の受付権限がありません。');
    if (mutation && (!a.businessMfa || scenario === 'mfa-required')) throw fail(403, 'MFA_REQUIRED', '業務追加認証が必要です。');
    if (current && (!a.currentRevision || scenario === 'update-required')) throw fail(409, 'CLIENT_UPDATE_REQUIRED', '新規操作の前に画面を更新してください。');
    return a.authority;
  };
  const find = (eventId: string, chargeId: string) => {
    const charge = charges.get(chargeId);
    if (!charge || charge.event_id !== eventId) throw fail(404, 'RESOURCE_NOT_FOUND', '対象を確認できません。');
    return charge;
  };
  const readCharge = (eventId: string, chargeId: string) => {
    const authority = principal(eventId), charge = find(eventId, chargeId);
    if (!authority.ownedEventIds.includes(eventId) && charge.assigned_operator_account_id !== authority.accountId && !hasCashPermission(authority, eventId, 'CORRECT_CASH')) throw fail(404, 'RESOURCE_NOT_FOUND', '対象を確認できません。');
    return structuredClone(charge);
  };
  const checkWindow = async (eventId: string) => {
    const event = options.event ? await options.event(eventId) : events.find(e => e.event_id === eventId);
    if (!event || event.event_id !== eventId) throw fail(503, 'DEPENDENCY_UNAVAILABLE', '同じイベントの現在設定を確認できません。');
    // SALES_ENDED charging is unspecified: provisionally stop ordinary charges, not a new adopted business rule.
    if (!['PUBLISHED', 'RUNNING'].includes(event.lifecycle)) throw fail(409, 'INVALID_STATE', '現在のイベント状態では通常の新規チャージ・付与を開始できません。既存結果を照会し、受領済み現金は管理者へ確認してください。');
    const window = options.window ? await options.window(eventId) : event.public_policy.charge_window;
    if (!window || !Number.isFinite(Date.parse(window.starts_at)) || !Number.isFinite(Date.parse(window.ends_at))) throw fail(503, 'DEPENDENCY_UNAVAILABLE', '現在のチャージ受付期間を確認できません。');
    if (scenario === 'closed' || now() < Date.parse(window.starts_at) || now() >= Date.parse(window.ends_at)) throw fail(409, 'INVALID_STATE', 'チャージ受付期間外です。受領済みの現金は管理者へ確認してください。');
  };
  const checkSuspension = (eventId: string) => {
    if (currentSuspensions.some(s => s.event_id === eventId && s.scope === 'EVENT' && s.active)) throw fail(409, 'INVALID_STATE', 'イベント全体の緊急停止中です。新規準備・付与は行いません。受領済みの現金は再受領・即返却せず管理者へ確認してください。');
  };
  const once = (identity: string) => { if (usedFaults.has(identity)) return false; usedFaults.add(identity); return true; };
  const readFault = (identity: string) => {
    if (['read-rate-limited', 'read-short-rate-limited'].includes(scenario) && once(identity)) {
      const seconds = scenario === 'read-short-rate-limited' ? '5' : '30';
      throw fail(429, 'RATE_LIMITED', `取得は${seconds}秒待機してください。`, seconds);
    }
    if (scenario === 'late-rate-limited' && identity.startsWith('result:') && once(identity)) throw fail(429, 'RATE_LIMITED', '結果照会は30秒待機してください。', '30');
    if (scenario === 'read-error') throw fail(503, 'DEPENDENCY_UNAVAILABLE', '正本に接続できません。');
  };
  const finalRejection = (e: unknown): e is ManagementReadError => e instanceof ManagementReadError && e.status >= 400 && e.status < 500 && e.status !== 429;
  const settle = (request: RequestRecord): Promise<void> => {
    if (request.processing) return request.processing;
    if (request.status !== 'PENDING' || !request.commit) return Promise.resolve();
    request.processing = (async () => {
      try { await request.commit!(); request.status = 'SUCCEEDED'; }
      catch (e) { if (!finalRejection(e)) throw e; request.status = 'REJECTED'; request.rejection = e; }
      finally { if (request.status !== 'PENDING') request.commit = undefined; }
    })().finally(() => { request.processing = undefined; });
    return request.processing;
  };
  const scheduleWorker = (request: RequestRecord, delay = 2500) => {
    if (disposed || options.autoSettle === false) return;
    const worker = setTimeout(() => {
      workers.delete(worker);
      // Retrying the same accepted server callback is independent of client GET/POST or connectivity.
      void settle(request).catch(() => {}).finally(() => { if (request.status === 'PENDING' && request.commit) scheduleWorker(request, 1000); });
    }, delay);
    workers.add(worker);
  };
  const write = async (eventId: string, operation: ChargeOperation, chargeId: string | undefined, input: ChargeBody, key: string): Promise<Charge> => {
    writes++;
    const actor = principal(eventId).accountId;
    if (typeof key !== 'string' || !/^[!-~]{1,128}$/.test(key)) throw fail(422, 'VALIDATION_ERROR', '要求キーの形式が不正です。');
    const body = structuredClone(input), fields = Object.keys(body);
    const allowed = operation === 'prepareCharge' ? ['identity_token', 'amount'] : operation === 'completeCharge'
      ? ['expected_version', 'amount', 'cash_received_confirmed', 'resolution_case_id'] : ['expected_version', 'cash_not_received_confirmed', 'reason'];
    if (fields.some(k => !allowed.includes(k)) || (operation === 'prepareCharge' && (!('identity_token' in body) || typeof body.identity_token !== 'string' || !body.identity_token)) ||
      (operation !== 'cancelUnreceivedCharge' && (!('amount' in body) || !validChargeAmount(body.amount))) ||
      (operation !== 'prepareCharge' && (!('expected_version' in body) || !validChargeVersion(body.expected_version))) ||
      (operation === 'completeCharge' && (!('cash_received_confirmed' in body) || body.cash_received_confirmed !== true)) ||
      (operation === 'cancelUnreceivedCharge' && (!('cash_not_received_confirmed' in body) || body.cash_not_received_confirmed !== true || !('reason' in body) || typeof body.reason !== 'string' || !/\S/.test(body.reason) || [...body.reason].length > 1000))) throw fail(422, 'VALIDATION_ERROR', '要求の項目・金額・版・現金確認が不正です。');
    const identity = JSON.stringify([actor, eventId, operation, key]);
    const fingerprint = await hash(['POST', eventId, operation, chargeId ?? null, body]);
    const old = requests.get(identity);
    if (old) {
      if (old.hash !== fingerprint) throw fail(409, 'IDEMPOTENCY_CONFLICT', '同じキーの内容・対象が異なります。');
      if (old.status === 'REJECTED') throw old.rejection;
      if (old.status === 'PENDING') throw fail(202, 'REQUEST_IN_PROGRESS', '元の要求は処理中です。');
      return readCharge(eventId, old.chargeId!);
    }
    const authority = principal(eventId, true, operation === 'prepareCharge');
    const permitted = operation === 'cancelUnreceivedCharge'
      ? hasCashPermission(authority, eventId, 'CORRECT_CASH') || (find(eventId, chargeId!).assigned_operator_account_id === actor && hasCashPermission(authority, eventId, 'CHARGE'))
      : hasCashPermission(authority, eventId, 'CHARGE');
    if (!permitted) throw fail(403, 'FORBIDDEN', '操作権限がありません。');
    if (scenario === 'rate-limited' && once(identity)) throw fail(429, 'RATE_LIMITED', '送信は30秒待機してください。', '30');
    if (scenario === 'late-rate-limited' && operation === 'completeCharge' && once(`late:${identity}`)) {
      await new Promise<void>(resolve => { const worker = setTimeout(() => { workers.delete(worker); resolve(); }, 13000); workers.add(worker); });
      throw fail(429, 'RATE_LIMITED', '遅れて返る元POSTの待機は5秒です。既存の長い待機は維持してください。', '5');
    }
    if (scenario === 'unknown') throw new TypeError('fixture request did not reach the server');
    const request: RequestRecord = { hash: fingerprint, eventId, operation, status: 'PENDING', chargeId };
    // Install the identity before awaiting token/period checks: concurrent replays share it.
    requests.set(identity, request);
    try {
      if (operation === 'prepareCharge') {
        request.commit = async () => {
          const token = tokens.get(await hash((body as import('./chargeContracts').PrepareCharge).identity_token));
          await checkWindow(eventId);
          const currentAuthority = principal(eventId, true, true, false);
          checkSuspension(eventId);
          if (!token || token.eventId !== eventId || token.purpose !== 'RECEPTION_IDENTITY') throw fail(409, 'INVALID_STATE', '受付用途とイベントを確認できません。');
          if (currentAuthority.accountId !== actor || !hasCashPermission(currentAuthority, eventId, 'CHARGE')) throw fail(403, 'FORBIDDEN', '現在の担当者・チャージ権限が一致しません。');
          if (token.consumed) throw fail(409, 'TOKEN_CONSUMED', '受付QRは使用済みです。元の準備を確認してください。');
          if (now() >= token.expiresAt) throw fail(409, 'TOKEN_EXPIRED', '受付QRが期限切れです。');
          const id = crypto.randomUUID(), date = time();
          const charge: Charge = { charge_id: id, event_id: eventId, target: structuredClone(token.subject), assigned_operator_account_id: actor,
            amount: (body as import('./chargeContracts').PrepareCharge).amount, currency: 'JPY', status: 'PREPARED', version: '1', created_at: date, checked_at: date };
          token.consumed = true; charges.set(id, charge); request.chargeId = id;
        };
      } else {
        request.commit = async () => {
          if (operation === 'completeCharge') await checkWindow(eventId);
          const a = principal(eventId, true, false, false), current = find(eventId, chargeId!);
          if (operation === 'completeCharge') checkSuspension(eventId);
          if (a.accountId !== actor) throw fail(403, 'FORBIDDEN', '担当者が一致しません。');
          if (operation === 'completeCharge' && (current.assigned_operator_account_id !== actor || !hasCashPermission(a, eventId, 'CHARGE'))) throw fail(403, 'FORBIDDEN', '現在のチャージ権限を持つ割当担当者だけが確定できます。');
          if (operation === 'cancelUnreceivedCharge' && !hasCashPermission(a, eventId, 'CORRECT_CASH') && (current.assigned_operator_account_id !== actor || !hasCashPermission(a, eventId, 'CHARGE'))) throw fail(403, 'FORBIDDEN', '未受領取消の権限がありません。');
          if (scenario === 'closed' && operation === 'completeCharge') throw fail(409, 'INVALID_STATE', '受付期間外です。');
          if (scenario === 'conflict' && once(`conflict:${chargeId}`)) charges.set(chargeId!, { ...current, version: (BigInt(current.version) + 1n).toString() });
          const charge = find(eventId, chargeId!);
          if (charge.status !== 'PREPARED' || charge.version !== (body as import('./chargeContracts').CompleteCharge).expected_version) throw fail(409, 'VERSION_CONFLICT', '現在の状態・版と一致しません。');
          const version = (BigInt(charge.version) + 1n).toString(), date = time();
          if (operation === 'cancelUnreceivedCharge') { charges.set(chargeId!, { ...charge, status: 'CANCELLED', version, checked_at: date }); return; }
          const completion = body as import('./chargeContracts').CompleteCharge;
          if (completion.amount !== charge.amount || completion.resolution_case_id !== undefined) throw fail(409, 'INVALID_STATE', '準備と金額・調査条件が一致しません。');
          const wallet = `${eventId}:${charge.target.account_id}`, balance = (balances.get(wallet) ?? 0n) + BigInt(charge.amount);
          if (balance > 999999999999999999999999999999n) throw fail(409, 'INVALID_STATE', '残高の技術的な表現範囲を超えます。');
          const transactionId = crypto.randomUUID();
          transactions.set(transactionId, { transaction_id: transactionId, event_id: eventId, type: 'CHARGE', status: 'SUCCEEDED', amount: charge.amount, currency: 'JPY', occurred_at: date });
          balances.set(wallet, balance);
          charges.set(chargeId!, { ...charge, status: 'SUCCEEDED', version, checked_at: date, transaction_id: transactionId, cash_received_confirmed: true });
        };
      }
      if (operation !== 'cancelUnreceivedCharge') { checkSuspension(eventId); await checkWindow(eventId); checkSuspension(eventId); }
      if (scenario === 'pending') {
        scheduleWorker(request);
        throw fail(202, 'REQUEST_IN_PROGRESS', 'fixture workerが処理中です。GET照会は更新を実行しません。');
      }
      await settle(request);
      if (request.status === 'REJECTED') throw request.rejection;
      if (scenario === 'lost-response') throw new TypeError('fixture response lost after commit');
      return readCharge(eventId, request.chargeId!);
    } catch (e) {
      if (finalRejection(e) && request.status === 'PENDING') { request.status = 'REJECTED'; request.rejection = e; request.commit = undefined; }
      else if (!(e instanceof ManagementReadError && e.status === 202) && request.status === 'PENDING') scheduleWorker(request);
      throw e;
    }
  };
  const adapter: ChargeAdapter = {
    async resolveQrToken(body) {
      principal(body.event_id, true, true); readFault(`resolve:${body.event_id}`);
      if (Object.keys(body).some(k => !['event_id', 'purpose', 'token'].includes(k)) || typeof body.token !== 'string' || !body.token || body.token.length > 4096) throw fail(422, 'VALIDATION_ERROR', 'QR照合の入力が不正です。');
      const token = tokens.get(await hash(body.token));
      if (body.purpose !== 'RECEPTION_IDENTITY' || !token || token.eventId !== body.event_id || token.purpose !== body.purpose) throw fail(409, 'INVALID_STATE', '受付用途・イベントが一致しません。');
      if (token.consumed) throw fail(409, 'TOKEN_CONSUMED', '使用済みの受付QRです。');
      if (now() >= token.expiresAt) throw fail(409, 'TOKEN_EXPIRED', '受付QRが期限切れです。');
      return { purpose: 'RECEPTION_IDENTITY', event_id: body.event_id, subject: structuredClone(token.subject), expires_at: new Date(token.expiresAt).toISOString() };
    },
    prepareCharge: (e, b, k) => write(e, 'prepareCharge', undefined, b, k),
    completeCharge: (e, c, b, k) => write(e, 'completeCharge', c, b, k),
    cancelUnreceivedCharge: (e, c, b, k) => write(e, 'cancelUnreceivedCharge', c, b, k),
    async getCharge(e, c) { resourceReads++; principal(e); readFault(`get:${c}`); return readCharge(e, c); },
    async getMyTransactionResultByKey(e, operation, key): Promise<ChargeResult> {
      resultReads++; const actor = principal(e).accountId; readFault(`result:${e}`);
      if (!['prepareCharge', 'completeCharge', 'cancelUnreceivedCharge'].includes(operation) || typeof key !== 'string' || !/^[!-~]{1,128}$/.test(key)) throw fail(422, 'VALIDATION_ERROR', '元キー照会の操作・ヘッダーが不正です。');
      const request = requests.get(JSON.stringify([actor, e, operation, key]));
      if (!request) return { status: 'UNKNOWN', checked_at: time() };
      if (request.chargeId) readCharge(e, request.chargeId);
      if (request.status === 'REJECTED') return { status: 'REJECTED', rejection: { code: request.rejection!.body.code, message: request.rejection!.body.message }, checked_at: time() };
      if (request.status === 'PENDING') return { status: 'PENDING', checked_at: time() };
      const charge = readCharge(e, request.chargeId!);
      return { status: 'SUCCEEDED', resource: { resource_type: 'charge', resource_id: charge.charge_id, query_path: `/v1/events/${e}/charges/${charge.charge_id}`, version: charge.version, status: charge.status }, checked_at: time() };
    },
    async listCharges(e, query) {
      const actor = principal(e).accountId; readFault(`list:${e}`);
      if (query.scope !== 'ASSIGNED' || (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100))) throw fail(422, 'VALIDATION_ERROR', '一覧条件が不正です。');
      const cursor = query.cursor ? cursors.get(query.cursor) : undefined;
      if (query.cursor && (!cursor || cursor.actor !== actor || cursor.event !== e)) throw fail(422, 'VALIDATION_ERROR', '一覧カーソルの対象が異なります。');
      const all = [...charges.values()].filter(c => c.event_id === e && c.assigned_operator_account_id === actor).reverse();
      const offset = cursor?.offset ?? 0, size = query.limit ?? 50;
      let next: string | null = null;
      if (offset + size < all.length) { next = `fixture-cursor-${cursors.size + 1}`; cursors.set(next, { actor, event: e, offset: offset + size }); }
      return { items: structuredClone(all.slice(offset, offset + size)), next_cursor: next, checked_at: time() };
    },
    async getTransaction(e, id) {
      principal(e); readFault(`transaction:${id}`);
      const charge = [...charges.values()].find(c => c.status === 'SUCCEEDED' && c.transaction_id === id && c.event_id === e);
      if (!charge) throw fail(404, 'RESOURCE_NOT_FOUND', '対象を確認できません。');
      readCharge(e, charge.charge_id); return structuredClone(transactions.get(id)!);
    },
  };
  return {
    adapter, setScenario(value: ChargeScenario) { scenario = value; usedFaults.clear(); },
    /** Fixture metadata, not an extra business API or persisted cash state. */
    setSuspensions(value: readonly Suspension[]) { currentSuspensions = structuredClone(value); },
    async issueFixtureToken(eventId: string, purpose = 'RECEPTION_IDENTITY', subject: ParticipantPreview = {
      account_id: '00000004-0000-4000-8000-000000000100', display_name: 'デモ来場者', verification_code: 'DEMO-1042',
    }) {
      const token = crypto.randomUUID(); tokens.set(await hash(token), { eventId, purpose, subject: structuredClone(subject), expiresAt: now() + 60000, consumed: false }); return token;
    },
    async settlePending() { for (const request of requests.values()) if (request.status === 'PENDING') await settle(request).catch(() => {}); },
    /** Synthetic clock control; never changes persisted settings or real client time. */
    advanceTime(milliseconds: number) { if (!Number.isFinite(milliseconds) || milliseconds < 0) throw new Error('Invalid fixture time'); clockOffset += milliseconds; },
    inspect() { return { charges: structuredClone([...charges.values()]), transactions: structuredClone([...transactions.values()]), balances: Object.fromEntries([...balances].map(([k, v]) => [k, v.toString()])), writes, resultReads, resourceReads }; },
    serverTime: time,
    dispose() { disposed = true; for (const worker of workers) clearTimeout(worker); workers.clear(); },
  };
}
export type ChargeFixture = ReturnType<typeof createChargeFixture>;
