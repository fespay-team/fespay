import type { ApiError, CreateShop, EventSettings, ManagementCommandResponse, ManagementRequestResult, Shop, UpdateShop } from './contracts';
import { createFixtureAdapter, ManagementReadError, type ManagementAdapter } from './adapter';
import { checkedAt, grants, profiles, type ProfileId, type ScenarioId } from './fixtures';
import { canDisplayShopManagement, currentGrants, ownsEvent, type DisplayAuthority } from './model';
import { createShopBody, shopDraft, shopFeatures, shopFeatureLabels, updateShopBody } from './shopModel';
import { SettingsValidationError } from './settingsModel';

export type ShopOperation = 'createShop' | 'updateShop';
export const shopScenarios = [ ['success', '通常の保存成功'], ['conflict', '409 版の競合'], ['validation', '422 項目エラー'],
  ['feature-dependency', '422 機能制約'], ['pending', '202 → 確認中 → 成功'], ['unknown', '結果不明 → 確認中 → 成功'],
  ['forbidden', '403 権限不足'], ['auth-required', '401 再ログイン'], ['unavailable', '503 結果不明'], ['load-error', '店舗取得エラー'],
  ['rate-limited', '429 → 3秒待機 → 元の要求を再試行'] ] as const;
export type ShopScenario = typeof shopScenarios[number][0];
export type ShopPolicy = Pick<EventSettings, 'features' | 'mobile_orders_enabled'>;
export interface ShopAdapter extends ManagementAdapter {
  getShop(eventId: string, shopId: string, signal: AbortSignal): Promise<Shop>;
  createShop(eventId: string, body: CreateShop, key: string, signal: AbortSignal): Promise<ManagementCommandResponse<Shop>>;
  updateShop(eventId: string, shopId: string, body: UpdateShop, key: string, signal: AbortSignal): Promise<ManagementCommandResponse<Shop>>;
  /** Local recovery: replays the original operation/body/key, then reads getShop.
   * It does not infer command success from a matching GET or send a new command key. */
  recoverShop(eventId: string, operation: ShopOperation, key: string): Promise<ManagementRequestResult>;
}
function failure(status: number, code: string, message: string, field?: string) {
  return new ManagementReadError(status, { code, message, request_id: 'management-shop-fixture', retryable: status >= 500 || status === 202,
    ...(field ? { field_errors: [{ location: 'BODY', field, reason: 'INVALID_COMBINATION' }] } : {}) });
}
/** Synthetic server behavior. This is not production authorization or business validation. */
export function createShopFixture(profileId: ProfileId, scenario: ScenarioId, shopRecords: Shop[], policy: (eventId: string) => ShopPolicy) {
  let mode: ShopScenario = 'success';
  const profile = profiles.find(p => p.id === profileId)!;
  const accountId = profile.accountId;
  const authority = (): DisplayAuthority => ({ accountId, ownedEventIds: profile.ownedEventIds, grants });
  const base = createFixtureAdapter(profileId, scenario, shopRecords);
  const conflicted = new Set<string>();
  const rateLimited = new Set<string>();
  type CommandRecord = { fingerprint: string; shopId: string; body: CreateShop | UpdateShop; operation: ShopOperation; mode: ShopScenario; polls: number; committed: boolean; commit: () => void; rejection?: { status: number; body: ApiError } };
  // Commands belong to this fixture's actor; role/ownership changes do not change the actor.
  const records = new Map<string, CommandRecord>();
  const commandIdentity = (eventId: string, operation: ShopOperation, key: string) => `${accountId}:${eventId}:${operation}:${key}`;
  const notFound = () => failure(404, 'RESOURCE_NOT_FOUND', '選択イベント内の店舗を確認できません。');
  const find = (eventId: string, shopId: string) => {
    const shop = shopRecords.find(s => s.event_id === eventId && s.shop_id === shopId);
    if (!shop) throw notFound();
    return shop;
  };
  const readableShop = (eventId: string, shopId: string) => {
    const shop = find(eventId, shopId), currentAuthority = authority();
    if (!ownsEvent(currentAuthority, eventId) && !currentGrants(currentAuthority, eventId).some(g => g.scope.role === 'EVENT_OPERATOR' ? shop.visible : g.scope.shop_id === shopId)) {
      if (!shop.visible) throw notFound();
      throw failure(403, 'FORBIDDEN', '対象店舗の表示資格がありません。');
    }
    return shop;
  };
  const authorize = (eventId: string, operation: ShopOperation, shopId?: string) => {
    if (operation === 'updateShop') readableShop(eventId, shopId!);
    if (!(operation === 'createShop' ? ownsEvent(authority(), eventId) : canDisplayShopManagement(authority(), eventId, shopId!))) throw failure(403, 'FORBIDDEN', 'この店舗操作の資格がありません。');
  };
  function business(eventId: string, shop: Pick<Shop, 'status' | 'features'>) {
    const rules = policy(eventId), f = shop.features;
    for (const [key, rule] of Object.entries(rules.features)) {
      if ((rule === 'PROHIBITED' && f[key as keyof typeof f]) || (rule === 'REQUIRED' && !f[key as keyof typeof f])) throw failure(422, 'FEATURE_DEPENDENCY', '主催者の禁止・必須指定と一致しません。', `/features/${key}`);
    }
    if (f.inventory && !f.products) throw failure(422, 'FEATURE_DEPENDENCY', '在庫には商品機能が必要です。', '/features/inventory');
    if (f.mobile_orders && (!rules.mobile_orders_enabled || !f.products || !f.orders)) throw failure(422, 'FEATURE_DEPENDENCY', 'モバイル注文には主催者の許可と商品・注文機能が必要です。', '/features/mobile_orders');
    if (shop.status === 'OPEN' && !f.payment_a && !f.payment_b && !f.fixed_qr) throw failure(422, 'FEATURE_DEPENDENCY', '全会計方式がOFFのため営業できません。', '/status');
  }
  const fingerprint = (body: CreateShop | UpdateShop) => JSON.stringify(body, Object.keys(body).concat(Object.keys('features' in body ? body.features : {})).sort());
  function validateInput(body: CreateShop | UpdateShop, operation: ShopOperation) {
    const fields: NonNullable<ApiError['field_errors']> = [];
    const check = (value: object, keys: readonly string[], prefix = '') => {
      for (const key of keys) if (!(key in value)) fields.push({ location: 'BODY', field: `${prefix}/${key}`, reason: 'REQUIRED' });
      for (const key of Object.keys(value)) if (!keys.includes(key)) fields.push({ location: 'BODY', field: `${prefix}/${key}`, reason: 'UNKNOWN_FIELD' });
    };
    check(body, operation === 'createShop' ? ['name', 'description'] : ['expected_version', 'name', 'description', 'status', 'visible', 'accepting_new_payments', 'features', 'reason']);
    for (const key of operation === 'createShop' ? ['name', 'description'] : ['name', 'description', 'expected_version', 'status', 'reason']) {
      if (typeof (body as unknown as Record<string, unknown>)[key] !== 'string') fields.push({ location: 'BODY', field: `/${key}`, reason: 'TYPE' });
    }
    if (operation === 'updateShop') {
      const b = body as UpdateShop;
      for (const key of ['visible', 'accepting_new_payments'] as const) if (typeof b[key] !== 'boolean') fields.push({ location: 'BODY', field: `/${key}`, reason: 'TYPE' });
      if (!/^[1-9][0-9]*$/.test(b.expected_version)) fields.push({ location: 'BODY', field: '/expected_version', reason: 'FORMAT' });
      if (!b.features || typeof b.features !== 'object') fields.push({ location: 'BODY', field: '/features', reason: 'TYPE' });
      else {
        check(b.features, Object.keys(shopFeatureLabels), '/features');
        for (const key of Object.keys(shopFeatureLabels) as (keyof Shop['features'])[]) if (typeof b.features[key] !== 'boolean') fields.push({ location: 'BODY', field: `/features/${key}`, reason: 'TYPE' });
      }
    }
    if (fields.length) throw new ManagementReadError(422, { code: 'VALIDATION_ERROR', message: '送信項目の形式を確認してください。', request_id: 'management-shop-fixture', retryable: false, field_errors: fields });
  }
  async function write(eventId: string, operation: ShopOperation, shopId: string | undefined, input: CreateShop | UpdateShop, key: string, signal: AbortSignal): Promise<ManagementCommandResponse<Shop>> {
    signal.throwIfAborted();
    if (operation === 'createShop') validateInput(input, operation);
    const body = structuredClone(input), identity = commandIdentity(eventId, operation, key), prior = records.get(identity);
    // Successes and final update refusals use current read authority on the original shop.
    // New/pending commands and refused creates (with no created shop) retain write authorization.
    const recovered = prior && (prior.committed || (operation === 'updateShop' && prior.rejection))
      ? await adapter.getShop(eventId, prior.shopId, signal) : undefined;
    if (!recovered) authorize(eventId, operation, shopId);
    // Conceal an inaccessible private update target before returning input errors.
    if (operation === 'updateShop') validateInput(input, operation);
    if (prior && (prior.fingerprint !== fingerprint(body) || (operation === 'updateShop' && prior.shopId !== shopId))) throw failure(409, 'IDEMPOTENCY_CONFLICT', '元の要求と送信内容が異なります。');
    if (prior) {
      if (prior.rejection) throw new ManagementReadError(prior.rejection.status, prior.rejection.body);
      if (prior.committed) return { status: operation === 'createShop' ? 201 : 200, data: recovered! };
      return { status: 202, error: { code: 'REQUEST_IN_PROGRESS', message: '元の要求を確認中です。', request_id: 'management-shop-fixture', retryable: true } };
    }
    if (mode === 'auth-required') throw failure(401, 'AUTH_REQUIRED', '再ログインしてください。');
    if (mode === 'forbidden') throw failure(403, 'FORBIDDEN', '現在の資格を確認してください。');
    if (mode === 'rate-limited' && !rateLimited.has(identity)) {
      rateLimited.add(identity);
      throw new ManagementReadError(429, { code: 'RATE_LIMITED', message: '要求が集中しています。3秒後に同じ要求を再試行してください。', request_id: 'management-shop-fixture', retryable: true }, '3');
    }
    const current = shopId ? find(eventId, shopId) : undefined;
    if (current && mode === 'conflict' && !conflicted.has(shopId!)) {
      conflicted.add(shopId!); current.version = (BigInt(current.version) + 1n).toString(); current.description = '別の管理操作で更新されました（fixture）。';
    }
    if (current && (body as UpdateShop).expected_version !== current.version) throw failure(409, 'VERSION_CONFLICT', '最新の版と一致しません。');
    if (mode === 'validation') throw failure(422, 'VALIDATION_ERROR', '項目を確認してください。', '/name');
    if (mode === 'feature-dependency') throw failure(422, 'FEATURE_DEPENDENCY', '主催者条件・機能の組合せを確認してください。', operation === 'updateShop' ? '/features/mobile_orders' : '/name');
    let target: Shop;
    try {
      if (operation === 'createShop') {
        const values = createShopBody(body), rules = policy(eventId);
        const features = shopFeatures(k => rules.features[k] === 'REQUIRED' || (rules.features[k] === 'OPTIONAL' && !['fixed_qr', 'mobile_orders'].includes(k)));
        if (!features.products && rules.features.inventory === 'OPTIONAL') features.inventory = false;
        target = { ...values, shop_id: crypto.randomUUID(), event_id: eventId, status: 'CLOSED', visible: false, accepting_new_payments: false, features, version: '1', checked_at: checkedAt };
      } else {
        const values = updateShopBody({ ...shopDraft(current!), ...body } as ReturnType<typeof shopDraft>, (body as UpdateShop).expected_version);
        const { expected_version: _, reason: __, ...fields } = values;
        target = { ...current!, ...fields, version: (BigInt(current!.version) + 1n).toString(), checked_at: new Date().toISOString() };
      }
      business(eventId, target);
    } catch (error) {
      if (error instanceof SettingsValidationError) throw new ManagementReadError(422, { code: 'VALIDATION_ERROR', message: error.message, request_id: 'management-shop-fixture', retryable: false,
        field_errors: Object.keys(error.fields).map(field => ({ location: 'BODY', field: `/${field.replaceAll('.', '/')}`, reason: 'OUT_OF_RANGE' })) });
      throw error;
    }
    const record: CommandRecord = { fingerprint: fingerprint(body), shopId: target.shop_id, body, operation, mode, polls: 0, committed: false, commit: () => {
      authorize(eventId, operation, shopId); business(eventId, target);
      if (current && find(eventId, current.shop_id).version !== (body as UpdateShop).expected_version) throw failure(409, 'VERSION_CONFLICT', '処理待ち中に版が変更されました。');
      if (current) shopRecords[shopRecords.findIndex(s => s.shop_id === current.shop_id)] = structuredClone(target);
      else shopRecords.push(structuredClone(target));
    } };
    records.set(identity, record);
    if (!['pending', 'unknown', 'unavailable'].includes(mode)) { record.commit(); record.committed = true; }
    if (mode === 'unknown') throw new Error('fixture connection lost');
    if (mode === 'unavailable') throw failure(503, 'DEPENDENCY_UNAVAILABLE', '保存結果を確認できません。');
    return record.committed ? { status: operation === 'createShop' ? 201 : 200, data: structuredClone(target) }
      : { status: 202, error: { code: 'REQUEST_IN_PROGRESS', message: '確認中です。', request_id: 'management-shop-fixture', retryable: true } };
  }
  const adapter: ShopAdapter = { ...base,
    async getShop(eventId, shopId, signal) {
      signal.throwIfAborted(); const shop = readableShop(eventId, shopId);
      if (mode === 'load-error') throw failure(503, 'DEPENDENCY_UNAVAILABLE', '店舗を取得できません。');
      return structuredClone(shop);
    },
    createShop: (eventId, body, key, signal) => write(eventId, 'createShop', undefined, body, key, signal),
    updateShop: (eventId, shopId, body, key, signal) => write(eventId, 'updateShop', shopId, body, key, signal),
    async recoverShop(eventId, operation, key) {
      const record = records.get(commandIdentity(eventId, operation, key)), checked_at = new Date().toISOString();
      if (!record) return { status: 'UNKNOWN', checked_at };
      if (record.rejection && operation === 'updateShop') await adapter.getShop(eventId, record.shopId, new AbortController().signal);
      else if (!record.committed) authorize(eventId, operation, operation === 'updateShop' ? record.shopId : undefined);
      if (!record.committed && !record.rejection && ++record.polls > 1) {
        try { record.commit(); record.committed = true; } catch (error) {
          if (!(error instanceof ManagementReadError)) throw error;
          record.rejection = { status: error.status, body: error.body };
        }
      }
      if (record.rejection) return { status: 'REJECTED', rejection: record.rejection.body, checked_at };
      const response = await write(eventId, operation, operation === 'updateShop' ? record.shopId : undefined, record.body, key, new AbortController().signal);
      if (response.status === 202) return { status: record.mode === 'unknown' ? 'UNKNOWN' : 'PENDING', checked_at };
      const data = await adapter.getShop(eventId, response.data.shop_id, new AbortController().signal);
      return { status: 'SUCCEEDED', resource: { resource_type: 'shop', resource_id: data.shop_id, query_path: `/v1/events/${eventId}/shops/${data.shop_id}`, version: data.version }, checked_at, data };
    },
  };
  return { adapter, setScenario(value: ShopScenario) { mode = value; conflicted.clear(); } };
}
