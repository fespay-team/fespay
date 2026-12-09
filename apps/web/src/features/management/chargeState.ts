import { ManagementReadError } from './adapter';
import type { Charge, ChargeAdapter, ChargeBody, ChargeOperation, ChargeTransaction, ParticipantPreview } from './chargeContracts';
import { chargeAccessMessage, chargeCashConflict, chargeDeadline, hasCashPermission, retrySeconds, validChargeAmount, verifyCharge, verifyChargeResult, type ChargeAccess } from './chargeModel';
import type { ChargeLease, ChargeRecovery, ChargeRecoveryRecord, ChargeWait } from './chargeRecovery';

type Attempt = { record: ChargeRecoveryRecord; body?: ChargeBody; outcome: 'uncertain' | 'rate-limited' | 'rejected'; rejectionRead?: boolean;
  retryReason?: 'before-first-post' | 'post-429'; pendingObserved?: boolean; retryReadEpoch?: number };
export interface ChargeState {
  status: 'input' | 'prepared' | 'checking' | 'succeeded' | 'cancelled' | 'investigating';
  token: string; amount: string; target?: ParticipantPreview; qrExpiresAt?: string; charge?: Charge; transaction?: ChargeTransaction;
  cash: 'unreceived' | 'received' | 'unknown'; reviewed: boolean; busy: boolean; locked: boolean;
  message: string; requestId?: string; storageError?: string; retryAt?: number;
  pendingOperation?: ChargeOperation; canRetry: boolean; rejected: boolean; accessBlocked: boolean;
  retryOriginalAllowed: boolean;
  recoveryRecord?: ChargeRecoveryRecord; queryOnly: boolean; canConfirmRejectedUnreceived: boolean;
  canonicalRequired: boolean; cashConflict: boolean; cashUnverified: boolean; canAcknowledgeRejection: boolean;
  records: ChargeRecoveryRecord[]; charges: Charge[]; listError?: string;
}
export function createChargeController(options: {
  actorId: string; eventId: string; adapter: ChargeAdapter; access: () => ChargeAccess;
  recovery: ChargeRecovery; lease: ChargeLease; foreground?: () => boolean; changed?: () => void;
}) {
  const { actorId, eventId, adapter, recovery, lease } = options;
  const listeners = new Set<() => void>();
  const foreground = options.foreground ?? (() => typeof document === 'undefined' || !document.hidden);
  let state: ChargeState = { status: 'input', token: '', amount: '', cash: 'unreceived', reviewed: false, busy: false, locked: false,
    message: '', canRetry: false, retryOriginalAllowed: false, rejected: false, accessBlocked: false, queryOnly: false, canConfirmRejectedUnreceived: false,
    canonicalRequired: false, cashConflict: false, cashUnverified: false, canAcknowledgeRejection: false, records: [], charges: [] };
  let record: ChargeRecoveryRecord | undefined, attempt: Attempt | undefined;
  // Actor-local memory survives hidden personal display, never persisted or shared with another actor.
  let knownCharge: Charge | undefined, resumeFlight: Promise<void> | undefined, resumeRequested = false;
  let resolvedToken: string | undefined;
  const environment = () => {
    const a = options.access();
    return JSON.stringify([a.authenticated, a.online, a.authority.accountId, a.businessMfa, hasCashPermission(a.authority, eventId, 'CHARGE'), hasCashPermission(a.authority, eventId, 'CORRECT_CASH'), foreground()]);
  };
  let lastEnvironment = environment();
  let cashLease = false, detached = false;
  let writeFlight: Attempt | undefined, reading = false, timedOut = false, initialized = false, sequence = 0;
  let firstUncertainAt = performance.now();
  const waitReceipts = new Map<string, { receipt: ChargeWait; deadline: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clearTimer = () => { clearTimeout(timer); timer = undefined; };
  const waiting = () => state.retryAt !== undefined && performance.now() < state.retryAt;
  const publish = (patch: Partial<ChargeState>) => {
    const next = { ...state, ...patch };
    state = { ...next, busy: reading || (!!writeFlight && !timedOut), locked: !!record || !!attempt || !!next.storageError,
      pendingOperation: attempt?.record.operation, canRetry: attempt?.outcome === 'rate-limited' && !!attempt.body,
      rejected: attempt?.outcome === 'rejected', recoveryRecord: record, queryOnly: detached && !cashLease };
    state.canConfirmRejectedUnreceived = canConfirmNonreceipt();
    state.canAcknowledgeRejection = canAcknowledge();
    state.retryOriginalAllowed = canRetryOriginal();
    for (const listener of listeners) listener();
    options.changed?.();
  };
  const stored = (change: () => void) => {
    try { change(); state = { ...state, records: recovery.records(), storageError: undefined }; return true; }
    catch { publish({ storageError: '復帰情報を保存・読取できません。新しい現金操作を停止しています。', message: '復帰記録を確認できません。未確認の要求を消去せず、管理者へ確認してください。' }); return false; }
  };
  const put = (next: ChargeRecoveryRecord) => {
    if (record && detached && !cashLease) {
      if (next.id !== record.id || next.key !== record.key || next.operation !== record.operation) return false;
      record = next; return true; // Query-only reference: never recreate or replace another tab's journal.
    }
    if (!stored(() => recovery.put(next, record))) return false; record = next; return true;
  };
  const forget = () => {
    if (record && !(detached && !cashLease) && !stored(() => recovery.remove(record!))) return false;
    record = undefined; detached = false; return true;
  };
  function canConfirmNonreceipt(ignoreBusy = false) {
    if (attempt?.outcome !== 'rejected' || !attempt.rejectionRead || state.canonicalRequired || state.cashConflict || state.cashUnverified || state.cash !== 'unknown' || detached || state.storageError || state.accessBlocked || (!ignoreBusy && state.busy) || waiting()) return false;
    const access = options.access(), charge = state.charge;
    if (chargeAccessMessage(access, actorId, eventId, true)) return false;
    return (record?.operation === 'prepareCharge' && !record.chargeId && !knownCharge && !charge && hasCashPermission(access.authority, eventId, 'CHARGE')) ||
      (record?.operation === 'cancelUnreceivedCharge' && charge?.status === 'PREPARED' && charge.charge_id === record.chargeId && charge.event_id === eventId &&
        (hasCashPermission(access.authority, eventId, 'CORRECT_CASH') || (charge.assigned_operator_account_id === actorId && hasCashPermission(access.authority, eventId, 'CHARGE'))));
  }
  function canAcknowledge(ignoreBusy = false) {
    if (attempt?.outcome !== 'rejected' || !attempt.rejectionRead || state.canonicalRequired || state.cashConflict || state.cashUnverified || (!ignoreBusy && state.busy) || waiting() || state.storageError || state.accessBlocked || !foreground() || chargeAccessMessage(options.access(), actorId, eventId)) return false;
    if (state.charge && ['SUCCEEDED', 'CANCELLED'].includes(state.charge.status)) return true;
    if (detached || state.cash !== 'unreceived' || chargeAccessMessage(options.access(), actorId, eventId, true)) return false;
    return (record?.operation === 'prepareCharge' && !record.chargeId && !knownCharge) ||
      (record?.operation === 'cancelUnreceivedCharge' && state.charge?.status === 'PREPARED' && state.charge.charge_id === record.chargeId);
  }
  function canRetryOriginal(ignoreBusy = false, original = attempt) {
    if (!original || original !== attempt || original.outcome !== 'rate-limited' || !original.body || original.pendingObserved ||
      detached || state.storageError || state.accessBlocked || state.cashConflict || state.cashUnverified ||
      (!ignoreBusy && state.busy) || writeFlight || waiting() || !foreground() || !record ||
      record.id !== original.record.id || record.actorId !== actorId || record.eventId !== eventId || record.key !== original.record.key || record.operation !== original.record.operation ||
      chargeAccessMessage(options.access(), actorId, eventId, true, record.operation === 'prepareCharge') || !mutationAllowed(record.operation)) return false;
    if (record.operation !== 'prepareCharge') {
      const charge = state.charge, body = original.body;
      return !state.canonicalRequired && charge?.status === 'PREPARED' && charge.charge_id === record.chargeId &&
        'expected_version' in body && body.expected_version === charge.version &&
        (record.operation === 'completeCharge' ? state.cash === 'received' && charge.assigned_operator_account_id === actorId && 'amount' in body && body.amount === charge.amount : state.cash === 'unreceived');
    }
    // Only a locally withheld POST or an actual POST 429 permits sending the held request.
    return (!state.canonicalRequired && original.retryReason === 'post-429') || (!!original.retryReason && original.retryReadEpoch === sequence &&
      !record.chargeId && !original.record.chargeId && !knownCharge && !state.charge && state.cash === 'unreceived');
  }
  const invalidateCanonical = () => {
    if (attempt) { attempt.rejectionRead = false; attempt.retryReadEpoch = undefined; }
    sequence++; publish({ canonicalRequired: !!record || !!knownCharge, reviewed: false });
  };
  const mergeWaits = () => {
    for (const receipt of recovery.waits(eventId)) {
      if (!waitReceipts.has(receipt.id)) {
        waitReceipts.set(receipt.id, { receipt, deadline: chargeDeadline(receipt.seconds, performance.now()) });
        if (attempt) attempt.retryReadEpoch = undefined;
      }
    }
    let retryAt = state.retryAt ?? 0;
    for (const wait of waitReceipts.values()) retryAt = Math.max(retryAt, wait.deadline);
    if (retryAt > performance.now()) state = { ...state, retryAt };
  };
  const syncRecovery = () => {
    let current: ChargeRecoveryRecord | undefined;
    if (!stored(() => { current = recovery.records().find(r => r.eventId === eventId); mergeWaits(); })) return false;
    if (record && (detached || !current || current.id !== record.id || (cashLease && JSON.stringify(current) !== JSON.stringify(record)))) {
      detached = true; return !waiting(); // Retain the old query/cash facts; absence is not noncommit.
    }
    // Removal by another tab is not proof of a cash outcome: keep our unresolved request for GET.
    if (!current || JSON.stringify(current) === JSON.stringify(record)) return !waiting();
    record = current; detached = false; attempt = current.phase === 'pending' ? { record: current, outcome: 'uncertain' } : undefined;
    const sameCharge = knownCharge !== undefined && knownCharge.charge_id === current.chargeId;
    if (!sameCharge) knownCharge = undefined;
    sequence++; firstUncertainAt = performance.now();
    publish({ status: 'checking', token: '', target: undefined, qrExpiresAt: undefined, charge: undefined, transaction: undefined,
      amount: '', cash: sameCharge ? state.cash : 'unknown', reviewed: false, canonicalRequired: true, cashConflict: false, cashUnverified: false, message: '別タブの復帰記録を確認しました。排他解除は未成立を意味しません。元キー・準備IDで確認し、現金状態を推測しないでください。' });
    return false;
  };
  const preflight = (mutation = false, current = false, retry?: Attempt) => {
    const heldPrepareRetry = retry && canRetryOriginal(true, retry);
    if (mutation && ((state.canonicalRequired && !heldPrepareRetry) || state.cashConflict || state.cashUnverified || !foreground())) { publish({ message: state.cashConflict || state.cashUnverified ? '正本と端末の現金事実を照合できません。元の準備と現金を保持し、管理者の現金調査へ進んでください。' : '復帰後の正本確認が必要です。現金操作を止め、元の準備・要求を照会してください。' }); return false; }
    if (mutation && state.accessBlocked) { publish({ message: '認証・権限の拒否を受信しました。復帰後に正本を再確認するまで送信しません。' }); return false; }
    const access = options.access();
    const message = chargeAccessMessage(access, actorId, eventId, mutation, current);
    if (message) {
      if (!state.canonicalRequired && (record || knownCharge)) invalidateCanonical();
      if (attempt) attempt.rejectionRead = false;
      const hidden = !access.authenticated || access.authority.accountId !== actorId ||
        (!hasCashPermission(access.authority, eventId, 'CHARGE') && !hasCashPermission(access.authority, eventId, 'CORRECT_CASH'));
      publish({ message, ...(hidden ? { token: '', qrExpiresAt: undefined, target: undefined, charge: undefined, transaction: undefined, charges: [] } : {}) });
      return false;
    }
    return true;
  };
  const expireWait = () => {
    if (state.retryAt !== undefined && !waiting()) {
      if (!syncRecovery()) return;
      if (!stored(() => {
        for (const { receipt, deadline } of waitReceipts.values()) if (performance.now() >= deadline) recovery.clearWait(eventId, receipt);
      })) return;
      // Keep seen IDs in memory: observing/removing a receipt never restarts or shortens another deadline.
      publish({ retryAt: undefined, message: '待機時間が終了しました。結果照会または元の要求の手動再試行ができます。' });
    }
  };
  const schedule = () => {
    clearTimer();
    if (!listeners.size) return;
    expireWait();
    if (waiting()) {
      if (Number.isFinite(state.retryAt)) timer = setTimeout(schedule, Math.min(state.retryAt! - performance.now(), 2147483647));
    } else if (!detached && attempt?.outcome === 'uncertain' && !state.accessBlocked && !reading && foreground() && !chargeAccessMessage(options.access(), actorId, eventId)) {
      timer = setTimeout(() => { if (foreground()) void controller.confirm(); else schedule(); }, performance.now() - firstUncertainAt < 30000 ? 2000 : 5000);
    }
  };
  const failed = (error: unknown, stale = false) => {
    if (error instanceof ManagementReadError && error.status === 429) {
      if (attempt) attempt.retryReadEpoch = undefined;
      const seconds = retrySeconds(error.retryAfter);
      const deadline = chargeDeadline(seconds, performance.now());
      // Preserve the local maximum even if persistence fails; other tabs merge all immutable receipts.
      publish({ retryAt: Math.max(state.retryAt ?? 0, deadline), ...(!stale && {
        message: '要求が集中しています。取得・送信は待機中です。現金と元の要求を保持しています。', requestId: error.body.request_id }) });
      stored(() => {
        const receipt = recovery.addWait(eventId, seconds);
        waitReceipts.set(receipt.id, { receipt, deadline }); mergeWaits();
      });
    } else {
      publish({ message: error instanceof ManagementReadError ? `${error.body.code}：${error.body.message} 元の要求と現金の状態を保持しています。` : '通信結果を確認できません。元の要求を照会してください。現金の再受領・返却はしないでください。',
        requestId: error instanceof ManagementReadError ? error.body.request_id : undefined });
      if (error instanceof ManagementReadError && [401, 403].includes(error.status) && !['MFA_REQUIRED', 'MFA_EXPIRED', 'AUTH_REAUTH_REQUIRED'].includes(error.body.code)) {
        invalidateCanonical(); resumeRequested = false;
        publish({ target: undefined, charge: undefined, transaction: undefined, charges: [], token: '', accessBlocked: true });
      }
    }
  };
  const checkResource = (resource: Charge) => {
    const charge = verifyCharge(resource, eventId, record?.chargeId ?? knownCharge?.charge_id);
    const expectedAmount = attempt?.body && 'amount' in attempt.body ? attempt.body.amount : knownCharge?.amount;
    const expectedTarget = knownCharge?.target.account_id ?? state.target?.account_id;
    if ((expectedAmount && charge.amount !== expectedAmount) || (expectedTarget && charge.target.account_id !== expectedTarget)) throw new Error('要求と返却対象が一致しません。');
    if (knownCharge && BigInt(charge.version) < BigInt(knownCharge.version)) throw new Error('古い版の応答です。');
    if (knownCharge?.status === 'SUCCEEDED' && (charge.status !== 'SUCCEEDED' || charge.transaction_id !== knownCharge.transaction_id)) throw new Error('成立済みの取引と一致しません。');
    return charge;
  };
  const acceptCanonical = (charge: Charge, fromList = false) => {
    // A list entry carries no local observation. Keep the physical fact only for the same preparation.
    if (knownCharge ? knownCharge.charge_id !== charge.charge_id : fromList) {
      state = { ...state, cash: 'unknown', transaction: undefined, reviewed: false };
    }
    knownCharge = charge;
    const otherCharges = state.charges.filter(item => item.charge_id !== charge.charge_id);
    state = { ...state, charges: charge.assigned_operator_account_id === actorId ? [charge, ...otherCharges] : otherCharges };
    const cashConflict = chargeCashConflict(charge, state.cash);
    const cashUnverified = !!record && state.cash === 'unknown' && charge.status === 'CANCELLED' && !charge.cash_returned_confirmed;
    publish({ canonicalRequired: false, accessBlocked: false, cashConflict, cashUnverified });
    if (cashConflict || cashUnverified) {
      publish({ charge, target: charge.target, amount: charge.amount, status: 'checking', reviewed: false,
        message: cashConflict ? '正本はCANCELLEDですが、端末では現金受領済みで返却記録がありません。元の準備・要求・受領事実を保持します。再受領・即時返却・別ID付与をせず、管理者の現金調査へ進んでください。'
          : '正本は未受領取消ですが、端末の現金事実は未確認です。未受領と推測せず、元の準備・要求を保持し、管理者の現金調査へ進んでください。' });
    }
    return !cashConflict && !cashUnverified;
  };
  const displayResource = (charge: Charge, confirmedCommand: boolean, fromList = false) => {
    if (!acceptCanonical(charge, fromList)) return;
    state = { ...state, qrExpiresAt: undefined };
    if (charge.status === 'PREPARED') {
      if (confirmedCommand && record?.operation !== 'prepareCharge') throw new Error('元の要求の完了状態を確認できません。');
      if (confirmedCommand && record) {
        if (!put({ ...record, chargeId: charge.charge_id, phase: 'prepared' })) return;
        attempt = undefined; sequence++;
      }
      publish({ charge, target: charge.target, amount: charge.amount, token: '', status: attempt ? 'checking' : 'prepared',
        reviewed: false,
        message: attempt ? '現在のPREPAREDを取得しましたが、元要求の未成立・現金未受領は断定できません。元キー照会を続けてください。'
          : '準備済みです。残高はまだ増えていません。対象者・照合番号・同額を確認してください。' });
    } else if (charge.status === 'SUCCEEDED' || charge.status === 'CANCELLED') {
      // A current resource alone must not claim that an unresolved command succeeded.
      if (!confirmedCommand && attempt) { publish({ charge, status: 'checking', message: '現在のチャージ状態を取得しました。元の要求の結果照会を続けてください。' }); return; }
      if (confirmedCommand && record?.operation === 'cancelUnreceivedCharge' && charge.status !== 'CANCELLED') throw new Error('取消要求の結果を確認できません。');
      const ownedRecord = !!record;
      if (!forget()) return;
      attempt = undefined; sequence++;
      if (ownedRecord) { cashLease = false; lease.release(); }
      publish({ charge, target: charge.target, amount: charge.amount, token: '', status: charge.status === 'SUCCEEDED' ? 'succeeded' : 'cancelled',
        cash: charge.cash_received_confirmed ? 'received' : state.cash,
        message: charge.status === 'SUCCEEDED' ? 'チャージ成立を正本で確認しました。現金の再受領は不要です。' : charge.cash_returned_confirmed ? '受領後の現金返却が記録された取消です。もう一度返却しないでください。' : '正本の未受領取消を確認しました。端末の現金確認とは区別して表示します。残高は変わりません。' });
    } else {
      if (record && confirmedCommand) put({ ...record, chargeId: charge.charge_id });
      publish({ charge, status: 'investigating', token: '', message: '現金調査中です。現金を再受領・返却せず管理者へ確認してください。案件の解決操作はこの画面では行いません。' });
    }
  };
  const claim = async () => {
    if (await lease.claim()) return true;
    publish({ message: '別タブで受付操作中、または安全なタブ間排他を利用できません。このタブから現金操作は送信しません。' }); return false;
  };
  const mutationAllowed = (operation: ChargeOperation) => {
    const authority = options.access().authority;
    return operation === 'cancelUnreceivedCharge'
      ? hasCashPermission(authority, eventId, 'CORRECT_CASH') || (state.charge?.assigned_operator_account_id === actorId && hasCashPermission(authority, eventId, 'CHARGE'))
      : hasCashPermission(authority, eventId, 'CHARGE');
  };
  const readTask = async (action: (ticket: number) => Promise<void>, failurePrefix = '') => {
    if (state.busy || reading || waiting() || !preflight()) return;
    expireWait(); reading = true; clearTimer(); const ticket = sequence; publish({});
    try {
      if (!syncRecovery() || ticket !== sequence || !preflight()) return;
      if (record && !detached && !(await claim())) return;
      if (!syncRecovery() || ticket !== sequence || !preflight()) return;
      if (detached && !cashLease) lease.release();
      await action(ticket); if (ticket === sequence && !chargeAccessMessage(options.access(), actorId, eventId)) publish({ accessBlocked: false });
    } catch (error) {
      // A stale financial response cannot replace data, but its actor/event Retry-After still applies.
      if (ticket === sequence || (error instanceof ManagementReadError && error.status === 429)) {
        failed(error, ticket !== sequence); if (ticket === sequence && failurePrefix) publish({ message: `${failurePrefix} ${state.message}` });
      }
    }
    finally { reading = false; if (!cashLease) lease.release(); publish({}); schedule(); if (resumeRequested) void resumeCanonical(); }
  };
  const resumeCanonical = (): Promise<void> => {
    if (resumeFlight) return resumeFlight;
    if (!resumeRequested || state.busy || reading || waiting() || !foreground() || chargeAccessMessage(options.access(), actorId, eventId)) return Promise.resolve();
    resumeRequested = false;
    resumeFlight = (async () => {
      if (attempt) await controller.confirm();
      if (state.canonicalRequired && (record?.chargeId || knownCharge) && !waiting()) await controller.refresh();
      if (!state.canonicalRequired && !waiting()) await controller.list();
    })().finally(() => { resumeFlight = undefined; if (resumeRequested) void resumeCanonical(); });
    return resumeFlight;
  };
  const send = async (original: Attempt, manualRetry = false) => {
    if (!original.body || state.busy || state.storageError || !preflight(true, original.record.operation === 'prepareCharge', manualRetry ? original : undefined)) return;
    expireWait();
    syncRecovery();
    if (waiting() && attempt === original && !manualRetry) {
      original.outcome = 'rate-limited'; original.retryReason = 'before-first-post';
      publish({ status: 'checking', message: '初回送信の前に共有待機を確認しました。期限後に元の要求を照会してから、保持した本文・キーで手動送信してください。' });
      schedule();
    }
    if (state.storageError || detached || waiting() || attempt !== original) return;
    if (manualRetry && !canRetryOriginal()) return;
    if (original.record.operation === 'completeCharge' && state.charge?.assigned_operator_account_id !== actorId) return;
    if (!mutationAllowed(original.record.operation)) return;
    original.retryReason = undefined; original.retryReadEpoch = undefined;
    writeFlight = original; timedOut = false; clearTimer(); publish({ status: 'checking', requestId: undefined });
    const ticket = sequence;
    const timeout = setTimeout(() => {
      if (attempt !== original) return;
      timedOut = true; original.outcome = 'uncertain'; firstUncertainAt = performance.now();
      publish({ message: '10秒応答がありません。結果確認中です。現金を再受領・返却せず、元の要求を照会します。' }); schedule();
    }, 10000);
    try {
      const body = structuredClone(original.body);
      const resource = original.record.operation === 'prepareCharge' ? await adapter.prepareCharge(eventId, body as import('./chargeContracts').PrepareCharge, original.record.key!)
        : original.record.operation === 'completeCharge' ? await adapter.completeCharge(eventId, original.record.chargeId!, body as import('./chargeContracts').CompleteCharge, original.record.key!)
          : await adapter.cancelUnreceivedCharge(eventId, original.record.chargeId!, body as import('./chargeContracts').CancelCharge, original.record.key!);
      if (attempt !== original || ticket !== sequence || !preflight()) return;
      displayResource(checkResource(resource), true);
    } catch (error) {
      if (attempt === original) {
        if (original.outcome !== 'rejected') {
          original.outcome = error instanceof ManagementReadError && error.status === 429 && !original.pendingObserved ? 'rate-limited' : 'uncertain';
          original.retryReason = original.outcome === 'rate-limited' ? 'post-429' : undefined;
        }
        firstUncertainAt = performance.now(); failed(error);
      } else if (error instanceof ManagementReadError && error.status === 429) failed(error, true);
    } finally {
      clearTimeout(timeout); if (writeFlight === original) writeFlight = undefined;
      publish({}); schedule(); if (resumeRequested) void resumeCanonical();
    }
  };
  const start = async (operation: ChargeOperation, body: ChargeBody) => {
    if (state.busy || waiting() || detached || attempt || state.storageError || !preflight(true, operation === 'prepareCharge')) return;
    if (!mutationAllowed(operation)) return;
    // Set the synchronous guard before awaiting the cross-tab lock.
    const ticket = sequence;
    reading = true; publish({});
    try {
      if (!(await claim()) || ticket !== sequence || !preflight(true, operation === 'prepareCharge')) return;
      if (!syncRecovery() || detached) return;
      const records = recovery.records();
      if (records.some(r => r.id !== record?.id)) { publish({ message: '別の未確認要求が残っています。元のイベント・要求の結果を先に確認してください。' }); return; }
      const next: ChargeRecoveryRecord = { id: record?.id ?? crypto.randomUUID(), actorId, eventId, operation, key: crypto.randomUUID(),
        ...(state.charge ? { chargeId: state.charge.charge_id } : {}), phase: 'pending' };
      if (!put(next)) { if (!record) lease.release(); return; }
      if (operation === 'prepareCharge') resolvedToken = undefined;
      cashLease = true;
      attempt = { record: next, body: structuredClone(body), outcome: 'uncertain' }; sequence++; firstUncertainAt = performance.now();
    } catch { stored(() => { throw new Error('Recovery unavailable'); }); }
    finally { reading = false; if (!cashLease) lease.release(); publish({}); }
    if (attempt?.record.operation === operation) await send(attempt);
  };
  stored(() => {
    record = recovery.records().find(r => r.eventId === eventId);
    mergeWaits();
  });
  if (record) {
    if (record.phase === 'pending') attempt = { record, outcome: 'uncertain' };
    state = { ...state, status: 'checking', cash: 'unknown', canonicalRequired: true, message: '復帰記録があります。元キー・準備IDで照会します。現金の受領状態を推測しません。' };
  }
  publish({});
  const controller = {
    getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); schedule(); return () => { listeners.delete(listener); if (!listeners.size) clearTimer(); }; },
    async revalidate(reason: 'access' | 'lifecycle' | 'storage' = 'access') {
      const currentEnvironment = environment(), changed = currentEnvironment !== lastEnvironment;
      if (reason !== 'storage' && (changed || (reason === 'lifecycle' && !state.canonicalRequired))) {
        lastEnvironment = currentEnvironment;
        if (record || knownCharge) { invalidateCanonical(); resumeRequested = true; }
        else if (state.status === 'input') {
          sequence++; resolvedToken = undefined;
          publish({ target: undefined, qrExpiresAt: undefined, reviewed: false });
        }
      }
      syncRecovery(); preflight(); publish({}); schedule();
      if (reason !== 'storage') await resumeCanonical();
    },
    edit(token: string, amount: string) {
      if (state.status !== 'input' || record || attempt || state.busy || !preflight()) return;
      if (token !== state.token) resolvedToken = undefined;
      publish({ token, amount, ...(token !== state.token ? { target: undefined, qrExpiresAt: undefined } : {}), message: '' });
    },
    async resolve() {
      if (state.status !== 'input' || record || attempt || !state.token || state.token.length > 4096 || /[:/\s]/.test(state.token) || !preflight(true, true)) { if (!record && /[:/\s]/.test(state.token)) publish({ message: 'fixture専用の不透明tokenだけを入力してください。URLへは移動しません。' }); return; }
      const token = state.token;
      await readTask(async ticket => {
        const qr = await adapter.resolveQrToken({ event_id: eventId, purpose: 'RECEPTION_IDENTITY', token });
        if (ticket !== sequence || token !== state.token || !preflight(true, true)) return;
        if (qr.purpose !== 'RECEPTION_IDENTITY' || qr.event_id !== eventId || !qr.subject.account_id || !qr.subject.display_name || !qr.subject.verification_code || !Number.isFinite(Date.parse(qr.expires_at))) throw new Error('受付QRの対象を確認できません。');
        resolvedToken = token;
        publish({ target: structuredClone(qr.subject), qrExpiresAt: qr.expires_at, message: '受付用QRを照合しました。金額を入力して準備してください。読取だけではチャージされません。' });
      });
    },
    async prepare() {
      if (state.status !== 'input' || record || attempt || !state.target || !state.token || state.token !== resolvedToken || !validChargeAmount(state.amount)) { if (!validChargeAmount(state.amount)) publish({ message: '金額は先頭ゼロのない1〜30桁の正の整数で入力してください。' }); return; }
      await start('prepareCharge', { identity_token: state.token, amount: state.amount });
    },
    review(value: boolean) { if (!state.canonicalRequired && !state.cashConflict && state.charge?.status === 'PREPARED' && !attempt && !state.busy) publish({ reviewed: value }); },
    async observeCash(cash: 'received' | 'unreceived') {
      if (state.charge?.status !== 'PREPARED' || attempt || detached || state.busy || state.storageError || waiting() || !state.reviewed || !preflight(true) || !hasCashPermission(options.access().authority, eventId, 'CHARGE')) return;
      reading = true; publish({});
      try {
        if (!(await claim()) || !preflight(true)) return;
        if (!syncRecovery() || detached || !record || !recovery.matches(record) || state.charge?.status !== 'PREPARED') return;
        if (state.charge.assigned_operator_account_id !== actorId) { publish({ message: '割当担当者が一致しません。現金受領の確定は行えません。' }); return; }
        if (state.cash === 'received' && cash === 'unreceived') return;
        cashLease = true;
        publish({ cash, message: cash === 'received' ? '現金受領を確認しました。同じ準備・同額を確定してください。画面を切り替えないでください。' : '現金未受領を明示確認しました。未受領取消ができます。' });
      } finally { reading = false; if (!cashLease) lease.release(); publish({}); }
    },
    async complete() {
      const charge = state.charge;
      if (charge?.status !== 'PREPARED' || state.cash !== 'received' || !state.reviewed || charge.assigned_operator_account_id !== actorId) return;
      await start('completeCharge', { expected_version: charge.version, amount: charge.amount, cash_received_confirmed: true });
    },
    async cancel(reason: string) {
      const charge = state.charge;
      if (charge?.status !== 'PREPARED' || state.cash !== 'unreceived' || !/\S/.test(reason) || [...reason].length > 1000) return;
      if (charge.assigned_operator_account_id !== actorId && !hasCashPermission(options.access().authority, eventId, 'CORRECT_CASH')) return;
      await start('cancelUnreceivedCharge', { expected_version: charge.version, cash_not_received_confirmed: true, reason });
    },
    async retryOriginal() {
      if (!canRetryOriginal() || !preflight(true, attempt?.record.operation === 'prepareCharge', attempt)) return;
      const original = attempt!, ticket = sequence;
      reading = true; publish({});
      let owned = false;
      try {
        owned = await claim();
        if (!owned || ticket !== sequence || attempt !== original || !syncRecovery() || !record || !recovery.matches(record) || !canRetryOriginal(true)) owned = false;
      } catch { owned = false; stored(() => { throw new Error('Recovery unavailable'); }); }
      finally { reading = false; if (!owned && !cashLease) lease.release(); publish({}); }
      try { if (owned) await send(original, true); }
      finally { if (!cashLease) lease.release(); }
    },
    async refresh() {
      const chargeId = record?.chargeId ?? knownCharge?.charge_id;
      if (!chargeId) return;
      await readTask(async ticket => {
        publish({ canonicalRequired: true });
        const charge = checkResource(await adapter.getCharge(eventId, chargeId));
        if (ticket !== sequence || !preflight()) return;
        displayResource(charge, false);
      });
    },
    async confirm() {
      if (!record) return;
      if (record.phase === 'prepared' && !attempt) { await controller.refresh(); return; }
      const original = attempt, current = record;
      await readTask(async ticket => {
        // A new lookup must establish both proofs again; an old GET is insufficient after a failed/unknown lookup.
        if (original) { original.rejectionRead = false; original.retryReadEpoch = undefined; }
        publish({});
        const result = verifyChargeResult(await adapter.getMyTransactionResultByKey(eventId, current.operation, current.key!));
        if (ticket !== sequence || record?.key !== current.key || !preflight()) return;
        if (result.status === 'REJECTED') {
          if (original) { original.outcome = 'rejected'; original.rejectionRead = !current.chargeId; }
          if (current.operation === 'prepareCharge' && !current.chargeId && !knownCharge) publish({ canonicalRequired: false });
          publish({ message: `元の要求の最終拒否：${result.rejection.code} ${result.rejection.message} 現金の受領事実は変更していません。` });
          if (current.chargeId) {
            if (!syncRecovery() || ticket !== sequence || !preflight()) return;
            const charge = checkResource(await adapter.getCharge(eventId, current.chargeId));
            if (ticket !== sequence || !preflight()) return;
            if (!acceptCanonical(charge)) return;
            if (original) original.rejectionRead = true;
            publish({ charge, target: charge.target, amount: charge.amount });
          }
        } else if (result.status === 'SUCCEEDED') {
          let chargeId = current.chargeId;
          if (result.resource) {
            if (result.resource.resource_type !== 'charge' || result.resource.query_path !== `/v1/events/${eventId}/charges/${result.resource.resource_id}` || (chargeId && chargeId !== result.resource.resource_id)) throw new Error('結果照会の対象が一致しません。');
            chargeId = result.resource.resource_id;
          } else {
            if (!chargeId || result.transaction.type !== 'CHARGE' || result.transaction.event_id !== eventId || !validChargeAmount(result.transaction.amount)) throw new Error('取引結果の対象が一致しません。');
          }
          if (!chargeId || !put({ ...current, chargeId })) return;
          if (!syncRecovery() || ticket !== sequence || !preflight()) return;
          const charge = checkResource(await adapter.getCharge(eventId, chargeId));
          if (ticket !== sequence || !preflight()) return;
          if (result.transaction && (charge.status !== 'SUCCEEDED' || charge.transaction_id !== result.transaction.transaction_id || charge.amount !== result.transaction.amount)) throw new Error('取引とチャージが一致しません。');
          displayResource(charge, true);
        } else {
          if (original && result.status === 'PENDING') { original.outcome = 'uncertain'; original.pendingObserved = true; original.retryReason = undefined; }
          else if (original?.retryReason && !original.pendingObserved && syncRecovery() && ticket === sequence) original.retryReadEpoch = sequence;
          publish({ message: `元の要求は${result.status === 'PENDING' ? '処理中' : '結果不明'}です。未成立とは断定できません。元キーで照会を続けてください。` });
        }
      });
    },
    async acknowledgeRejection() {
      if (!canAcknowledge() || !preflight()) return;
      const original = attempt, ticket = sequence; reading = true; publish({});
      try {
        if (!(detached && state.charge && ['SUCCEEDED', 'CANCELLED'].includes(state.charge.status)) && !(await claim())) return;
        if (attempt !== original || ticket !== sequence || !syncRecovery() || !preflight() || !canAcknowledge(true)) return;
        if (state.charge && ['SUCCEEDED', 'CANCELLED'].includes(state.charge.status)) {
          const charge = state.charge; attempt = undefined;
          displayResource(charge, false);
          if (record) { attempt = original; publish({}); return; }
          publish({ message: `元の要求の最終拒否と、同じ準備の既存${charge.status === 'SUCCEEDED' ? '成立' : '取消'}結果を確認しました。新しい金銭処理は行っていません。` });
          return;
        }
        if (state.cash !== 'unreceived' || detached || !record || !recovery.matches(record) || !preflight(true)) return;
        if (state.charge?.status === 'PREPARED' && record) {
          if (!mutationAllowed('cancelUnreceivedCharge')) return;
          if (!put({ ...record, phase: 'prepared' })) return;
          cashLease = true; attempt = undefined; sequence++; publish({ status: 'prepared', reviewed: false, message: '最終拒否と現在の準備を確認しました。対象・現金を再確認して操作してください。' });
        } else if (record.operation === 'prepareCharge' && !record.chargeId && !knownCharge && !state.charge && forget()) {
          attempt = undefined; sequence++; cashLease = false; lease.release(); publish({ status: 'input', token: '', target: undefined, message: '最終拒否を確認しました。新しい受付情報を入力できます。' });
        }
      } catch (error) { failed(error); }
      finally { reading = false; if (!cashLease) lease.release(); publish({}); schedule(); }
    },
    async confirmRejectedUnreceived() {
      if (!canConfirmNonreceipt() || !preflight(true)) return;
      const original = attempt, ticket = sequence; reading = true; publish({});
      try {
        if (!(await claim()) || !syncRecovery() || detached || attempt !== original || ticket !== sequence || !record || !recovery.matches(record) || !preflight(true) || !canConfirmNonreceipt(true)) return;
        if (record.operation === 'cancelUnreceivedCharge') {
          original!.rejectionRead = false;
          const charge = checkResource(await adapter.getCharge(eventId, record.chargeId!));
          if (!syncRecovery() || detached || attempt !== original || ticket !== sequence || !record || !recovery.matches(record) || !preflight(true)) return;
          if (!acceptCanonical(charge)) return;
          publish({ charge, target: charge.target, amount: charge.amount }); original!.rejectionRead = true;
          if (charge.status !== 'PREPARED' || !mutationAllowed('cancelUnreceivedCharge')) { publish({ message: '現在の正本が未受領取消へ戻れる準備状態ではありません。現金の状態を変更していません。' }); return; }
        }
        cashLease = true;
        publish({ cash: 'unreceived', message: '元要求の最終拒否と現金未受領を明示確認しました。拒否内容を確認してから準備の操作へ戻れます。' });
      } catch (error) { failed(error); }
      finally { reading = false; if (!cashLease) lease.release(); publish({}); schedule(); }
    },
    async list() {
      await readTask(async ticket => {
        const items: Charge[] = [], seen = new Set<string>(); let cursor: string | undefined;
        do {
          if (!syncRecovery() || ticket !== sequence || !preflight()) return;
          const page = await adapter.listCharges(eventId, { scope: 'ASSIGNED', cursor, limit: 50 });
          if (ticket !== sequence || !preflight()) return;
          for (const item of page.items) {
            const charge = verifyCharge(item, eventId);
            if (charge.assigned_operator_account_id !== actorId) throw new Error('担当範囲外の一覧です。');
            items.push(charge);
          }
          if (page.next_cursor && seen.has(page.next_cursor)) throw new Error('一覧カーソルが循環しています。');
          cursor = page.next_cursor ?? undefined; if (cursor) seen.add(cursor);
        } while (cursor);
        publish({ charges: items, listError: undefined });
      });
    },
    async open(charge: Charge) {
      if (record || attempt || state.busy || state.canonicalRequired || state.cashConflict || !preflight() || charge.assigned_operator_account_id !== actorId) return;
      const reference = verifyCharge(charge, eventId);
      await readTask(async ticket => {
        const current = verifyCharge(await adapter.getCharge(eventId, reference.charge_id), eventId, reference.charge_id);
        if (ticket !== sequence || !preflight() || current.assigned_operator_account_id !== actorId) return;
        if (current.status === 'PREPARED' || current.status === 'INVESTIGATING') {
          if (!(await claim()) || !syncRecovery() || !preflight()) return;
          if (recovery.records().length) return;
          const next: ChargeRecoveryRecord = { id: current.charge_id, actorId, eventId, operation: 'prepareCharge', chargeId: current.charge_id, phase: 'prepared' };
          // Resource reference only: opening an item never invents a submitted key.
          if (!put(next)) return;
          cashLease = true;
        }
        displayResource(current, false, true);
      });
    },
    async transaction() {
      const charge = state.charge;
      if (charge?.status !== 'SUCCEEDED') return;
      await readTask(async ticket => {
        const transaction = await adapter.getTransaction(eventId, charge.transaction_id);
        if (ticket !== sequence || !preflight()) return;
        if (transaction.transaction_id !== charge.transaction_id || transaction.event_id !== eventId || transaction.type !== 'CHARGE' || transaction.status !== 'SUCCEEDED' || transaction.currency !== 'JPY' || transaction.amount !== charge.amount || !Number.isFinite(Date.parse(transaction.occurred_at))) throw new Error('取引情報が一致しません。');
        publish({ transaction });
      }, 'チャージの成立確認は維持しています。追加の取引情報を取得できません。');
    },
    another() {
      if (record || attempt || state.busy || state.canonicalRequired || state.cashConflict || state.cashUnverified || !state.charge || chargeCashConflict(state.charge, state.cash) || !['succeeded', 'cancelled'].includes(state.status) || !preflight()) return;
      knownCharge = undefined; sequence++; publish({ status: 'input', charge: undefined, transaction: undefined, target: undefined, amount: '', token: '', cash: 'unreceived', reviewed: false, message: '' });
    },
    async load() {
      if (initialized) return; initialized = true;
      if (record) await controller.confirm();
      if (!waiting()) await controller.list();
    },
    /** External timers/listeners stop on unmount; journal/attempt remain in the actor workspace. */
    suspend() { clearTimer(); },
  };
  return controller;
}
export type ChargeController = ReturnType<typeof createChargeController>;
