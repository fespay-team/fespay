import type { ApiError, ManagementRequestResult } from './contracts';
import { ManagementReadError } from './adapter';
import type { ManagementCommandResponse } from './contracts';
import { settingsErrorMessage, serverFieldErrors, SettingsValidationError } from './settingsModel';

// Local editing states shared by M02 and M03; never wire transaction states.
export interface SettingsSectionState<R, D> {
  loading: boolean;
  loadError?: string;
  resource?: R;
  draft?: D;
  status: 'idle' | 'saving' | 'saved' | 'pending' | 'rate-limited' | 'conflict' | 'error';
  /** Deadline on the performance.now() timeline, not a wall-clock timestamp. */
  retryAt?: number;
  /** Kept after expiry until a manual read; remount must not retry a throttled read. */
  readRetry?: 'load' | 'conflict';
  checking: boolean;
  message: string;
  fields: Record<string, string>;
  latest?: R;
}
export function createManagementSection<R extends { version: string; event_id: string }, D, B>(options: {
  eventId: string; resourceType: 'event' | 'settings' | 'shop'; canEdit: () => boolean;
  resourceId: (resource: R) => string; verifyResource?: (resource: R) => boolean; initialDraft?: D;
  successStatus?: 200 | 201;
  recover: (key: string) => Promise<ManagementRequestResult<R>>; errorMessage?: (error: ApiError) => string;
  read?: () => Promise<R>; draft: (resource: R) => D; body: (draft: D, resource: R | undefined) => B;
  write: (body: B, key: string) => Promise<ManagementCommandResponse<R>>;
}) {
  let state: SettingsSectionState<R, D> = { loading: Boolean(options.read), draft: options.initialDraft, status: 'idle', checking: false, message: '', fields: {} };
  const listeners = new Set<() => void>();
  let loadPromise: Promise<void> | undefined;
  let attempt: { key: string; body: B } | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const errorMessage = options.errorMessage ?? settingsErrorMessage;
  const publish = (patch: Partial<typeof state>) => { state = { ...state, ...patch }; for (const listener of listeners) listener(); };
  const clearRetryTimer = () => { clearTimeout(retryTimer); retryTimer = undefined; };
  const waiting = () => state.retryAt !== undefined && performance.now() < state.retryAt;
  const scheduleRetry = () => {
    clearRetryTimer();
    if (state.retryAt === undefined) return;
    if (!waiting()) {
      publish({ retryAt: undefined, message: state.readRetry
        ? state.readRetry === 'load' ? '待機時間が終了しました。再読込ボタンで取得できます。' : '待機時間が終了しました。「最新情報を確認」で再取得できます。競合と編集内容を保持しています。'
        : state.status === 'pending'
        ? '待機時間が終了しました。元のキーで保存結果を確認してください。'
        : '待機時間が終了しました。保持した元の本文とキーで再試行できます。' });
    } else if (listeners.size && Number.isFinite(state.retryAt)) {
      // Long waits are split to avoid setTimeout's signed 32-bit overflow. Never auto-send.
      retryTimer = setTimeout(scheduleRetry, Math.min(state.retryAt - performance.now(), 2147483647));
    }
  };
  const rateLimited = (error: ManagementReadError, operation: 'pending' | 'rate-limited' | 'load' | 'conflict') => {
    const raw = error.retryAfter;
    const seconds = typeof raw === 'string' && raw.length > 0 && !/[^0-9]/.test(raw) ? Number(raw) : 5;
    // If this clock pauses during system sleep, keep the longer wait; never add wall-clock deltas.
    const now = performance.now();
    // An unrepresentably large valid delay stays blocked instead of wrapping or rounding down.
    const retryAt = seconds <= Math.floor((Number.MAX_SAFE_INTEGER - now) / 1000) ? now + seconds * 1000 : Infinity;
    const readRetry = operation === 'load' || operation === 'conflict' ? operation : undefined;
    publish({ status: operation === 'load' || operation === 'conflict' ? state.status : operation, readRetry, retryAt, message: readRetry
      ? `${errorMessage(error.body)} ${readRetry === 'load' ? '再読込は待機中です。待機終了後に再読込ボタンで取得してください。' : '最新情報の取得は待機中です。競合と編集内容を保持しています。待機終了後に「最新情報を確認」で再取得してください。'}`
      : operation === 'pending'
      ? '結果確認中です。要求が集中しています。待機後、元のキーで結果照会を続けてください。'
      : '再試行待機中です。要求が集中しています。待機後、保持した元の本文とキーで再試行してください。編集内容はロックしています。' });
    scheduleRetry();
  };
  const verify = (resource: R) => { if (resource.event_id !== options.eventId || !/^[1-9][0-9]*$/.test(resource.version) || (options.verifyResource && !options.verifyResource(resource))) throw new Error('対象イベントまたは版を確認できません。'); return resource; };
  const apiError = (error: unknown): ApiError => error instanceof ManagementReadError ? error.body : { code: 'RESULT_UNKNOWN', message: '通信結果を確認できません。元の要求の結果照会を続けてください。', request_id: 'management-settings-client', retryable: true };
  const succeeded = (resource: R) => {
    const current = verify(resource);
    clearRetryTimer();
    attempt = undefined;
    publish({ resource: current, draft: options.draft(current), status: 'saved', checking: false, retryAt: undefined, message: '保存済みです。返却された最新の版を使用しています。', fields: {}, latest: undefined });
  };
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener); scheduleRetry();
      return () => { listeners.delete(listener); if (!listeners.size) clearRetryTimer(); };
    },
    startAnother() {
      if (options.read || !options.initialDraft || state.status !== 'saved') return;
      publish({ resource: undefined, draft: structuredClone(options.initialDraft), status: 'idle', message: '', fields: {}, latest: undefined });
    },
    async load({ automatic = false }: { automatic?: boolean } = {}) {
      if (loadPromise) return loadPromise;
      if (state.resource || !options.read || waiting() || (automatic && state.readRetry === 'load')) return;
      const read = options.read;
      clearRetryTimer();
      publish({ loading: true, loadError: undefined, retryAt: undefined, readRetry: undefined, message: '' });
      loadPromise = (async () => {
        try { const resource = verify(await read()); publish({ resource, draft: options.draft(resource), loading: false }); }
        catch (error) {
          publish({ loading: false, loadError: error instanceof ManagementReadError ? errorMessage(error.body) : '設定を取得できませんでした。再読込してください。' });
          if (error instanceof ManagementReadError && error.status === 429) rateLimited(error, 'load');
        }
        finally { loadPromise = undefined; }
      })();
      return loadPromise;
    },
    edit(draft: D) {
      if (state.loading || ['saving', 'pending', 'rate-limited'].includes(state.status) || !options.canEdit()) return;
      publish({ draft, status: state.status === 'conflict' ? 'conflict' : 'idle', message: state.status === 'conflict' ? state.message : '未保存の変更があります。', fields: {} });
    },
    async save() {
      if ((options.read && !state.resource) || (!options.read && state.status === 'saved') || !state.draft || ['saving', 'pending', 'conflict'].includes(state.status)) return;
      if (state.status === 'rate-limited' && waiting()) return;
      if (!options.canEdit()) { publish({ status: state.status === 'rate-limited' ? 'rate-limited' : 'error', message: errorMessage({ code: 'FORBIDDEN', message: '', request_id: 'management-settings-client', retryable: false }) }); return; }
      if (state.status !== 'rate-limited') {
        try { attempt = { key: crypto.randomUUID(), body: structuredClone(options.body(state.draft, state.resource)) }; }
        catch (error) { if (error instanceof SettingsValidationError) publish({ status: 'error', message: error.message, fields: error.fields }); else throw error; return; }
      }
      const original = attempt!;
      clearRetryTimer();
      publish({ status: 'saving', retryAt: undefined, message: '保存中です。', fields: {}, latest: undefined });
      try {
        const response = await options.write(structuredClone(original.body), original.key);
        if (response.status !== 202 && response.status === (options.successStatus ?? 200)) succeeded(response.data);
        else publish({ status: 'pending', message: '確認中です。保存の成功・失敗はまだ確定していません。元の要求の結果を確認してください。' });
      } catch (error) {
        const e = apiError(error);
        if (error instanceof ManagementReadError && error.status === 429) rateLimited(error, 'rate-limited');
        else if (!(error instanceof ManagementReadError) || error.status >= 500 || error.status === 202 || ['REQUEST_IN_PROGRESS', 'RESULT_UNKNOWN'].includes(e.code)) {
          publish({ status: 'pending', message: '確認中です。応答を確認できないため保存の成功・失敗は断定しません。元の要求の結果を確認してください。' });
        } else publish({ status: e.code === 'VERSION_CONFLICT' ? 'conflict' : 'error', message: errorMessage(e), fields: serverFieldErrors(e) });
      }
    },
    async confirm() {
      if (!attempt || state.status !== 'pending' || state.checking || waiting()) return;
      const original = attempt;
      clearRetryTimer();
      publish({ checking: true, retryAt: undefined });
      try {
        const result = await options.recover(original.key);
        if (result.status === 'SUCCEEDED') {
          const expectedId = options.read && state.resource ? options.resourceId(state.resource) : undefined;
          if (result.resource.resource_type !== options.resourceType || (expectedId !== undefined && result.resource.resource_id !== expectedId)) throw new Error('結果の対象を確認できません。');
          // A command reference proves the effect; fetch the current resource before showing saved.
          const resource = options.read ? await options.read() : result.data;
          if (!resource || options.resourceId(resource) !== result.resource.resource_id) throw new Error('結果の対象を確認できません。');
          succeeded(resource);
        } else if (result.status === 'REJECTED') {
          publish({ status: result.rejection.code === 'VERSION_CONFLICT' ? 'conflict' : 'error', message: errorMessage({ ...result.rejection, request_id: 'management-settings-result', retryable: false }) });
        } else publish({ message: `確認中（${result.status}）です。新しい要求は送らず、元の要求の結果照会を続けてください。` });
      } catch (error) {
        if (error instanceof ManagementReadError && error.status === 429) rateLimited(error, 'pending');
        else publish({ message: `確認中です。${error instanceof ManagementReadError ? errorMessage(error.body) : '最新の正本を確認できません。'} 元の要求を保持しています。結果照会を続けてください。` });
      } finally { publish({ checking: false }); }
    },
    async refreshConflict() {
      if (state.status !== 'conflict' || state.checking || !options.read || waiting()) return;
      const read = options.read;
      clearRetryTimer();
      // A previous comparison is no longer a successfully fetched latest resource.
      publish({ checking: true, latest: undefined, retryAt: undefined, readRetry: undefined });
      try { publish({ latest: verify(await read()), message: '最新の正本を取得しました。編集内容は変更していません。差分を確認してください。' }); }
      catch (error) {
        if (error instanceof ManagementReadError && error.status === 429) rateLimited(error, 'conflict');
        else publish({ message: error instanceof ManagementReadError ? errorMessage(error.body) : '最新情報を取得できません。編集内容を保持しています。' });
      }
      finally { publish({ checking: false }); }
    },
    acceptLatestVersion() {
      if (state.status !== 'conflict' || !state.latest || state.checking) return;
      publish({ resource: state.latest, latest: undefined, status: 'idle', message: '最新の版で編集を続けます。保持した編集内容を再確認してから保存してください。' });
    },
  };
}
