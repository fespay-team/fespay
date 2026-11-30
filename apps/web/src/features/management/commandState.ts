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
  status: 'idle' | 'saving' | 'saved' | 'pending' | 'conflict' | 'error';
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
  let attempt: { key: string } | undefined;
  const errorMessage = options.errorMessage ?? settingsErrorMessage;
  const publish = (patch: Partial<typeof state>) => { state = { ...state, ...patch }; for (const listener of listeners) listener(); };
  const verify = (resource: R) => { if (resource.event_id !== options.eventId || !/^[1-9][0-9]*$/.test(resource.version) || (options.verifyResource && !options.verifyResource(resource))) throw new Error('対象イベントまたは版を確認できません。'); return resource; };
  const apiError = (error: unknown): ApiError => error instanceof ManagementReadError ? error.body : { code: 'RESULT_UNKNOWN', message: '通信結果を確認できません。元の要求の結果照会を続けてください。', request_id: 'management-settings-client', retryable: true };
  const succeeded = (resource: R) => {
    const current = verify(resource);
    attempt = undefined;
    publish({ resource: current, draft: options.draft(current), status: 'saved', checking: false, message: '保存済みです。返却された最新の版を使用しています。', fields: {}, latest: undefined });
  };
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    startAnother() {
      if (options.read || !options.initialDraft || state.status !== 'saved') return;
      publish({ resource: undefined, draft: structuredClone(options.initialDraft), status: 'idle', message: '', fields: {}, latest: undefined });
    },
    async load() {
      if (loadPromise) return loadPromise;
      if (state.resource || !options.read) return;
      const read = options.read;
      publish({ loading: true, loadError: undefined });
      loadPromise = (async () => {
        try { const resource = verify(await read()); publish({ resource, draft: options.draft(resource), loading: false }); }
        catch (error) { publish({ loading: false, loadError: error instanceof ManagementReadError ? errorMessage(error.body) : '設定を取得できませんでした。再読込してください。' }); }
        finally { loadPromise = undefined; }
      })();
      return loadPromise;
    },
    edit(draft: D) {
      if (state.loading || state.status === 'saving' || state.status === 'pending' || !options.canEdit()) return;
      publish({ draft, status: state.status === 'conflict' ? 'conflict' : 'idle', message: state.status === 'conflict' ? state.message : '未保存の変更があります。', fields: {} });
    },
    async save() {
      if ((options.read && !state.resource) || (!options.read && state.status === 'saved') || !state.draft || ['saving', 'pending', 'conflict'].includes(state.status)) return;
      if (!options.canEdit()) { publish({ status: 'error', message: errorMessage({ code: 'FORBIDDEN', message: '', request_id: 'management-settings-client', retryable: false }) }); return; }
      let body: B;
      try { body = options.body(state.draft, state.resource); }
      catch (error) { if (error instanceof SettingsValidationError) publish({ status: 'error', message: error.message, fields: error.fields }); else throw error; return; }
      attempt = { key: crypto.randomUUID() };
      publish({ status: 'saving', message: '保存中です。', fields: {}, latest: undefined });
      try {
        const response = await options.write(body, attempt.key);
        if (response.status !== 202 && response.status === (options.successStatus ?? 200)) succeeded(response.data);
        else publish({ status: 'pending', message: '確認中です。保存の成功・失敗はまだ確定していません。元の要求の結果を確認してください。' });
      } catch (error) {
        const e = apiError(error);
        if (!(error instanceof ManagementReadError) || error.status >= 500 || error.status === 202 || ['REQUEST_IN_PROGRESS', 'RESULT_UNKNOWN'].includes(e.code)) {
          publish({ status: 'pending', message: '確認中です。応答を確認できないため保存の成功・失敗は断定しません。元の要求の結果を確認してください。' });
        } else publish({ status: e.code === 'VERSION_CONFLICT' ? 'conflict' : 'error', message: errorMessage(e), fields: serverFieldErrors(e) });
      }
    },
    async confirm() {
      if (!attempt || state.status !== 'pending' || state.checking) return;
      const original = attempt;
      publish({ checking: true });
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
        publish({ message: `確認中です。${error instanceof ManagementReadError ? errorMessage(error.body) : '最新の正本を確認できません。'} 元の要求を保持しています。結果照会を続けてください。` });
      } finally { publish({ checking: false }); }
    },
    async refreshConflict() {
      if (state.status !== 'conflict' || state.checking || !options.read) return;
      const read = options.read;
      publish({ checking: true });
      try { publish({ latest: verify(await read()), message: '最新の正本を取得しました。編集内容は変更していません。差分を確認してください。' }); }
      catch (error) { publish({ message: error instanceof ManagementReadError ? errorMessage(error.body) : '最新情報を取得できません。編集内容を保持しています。' }); }
      finally { publish({ checking: false }); }
    },
    acceptLatestVersion() {
      if (state.status !== 'conflict' || !state.latest || state.checking) return;
      publish({ resource: state.latest, latest: undefined, status: 'idle', message: '最新の版で編集を続けます。保持した編集内容を再確認してから保存してください。' });
    },
  };
}
