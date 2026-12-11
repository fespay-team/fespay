import { createChargeController, type ChargeController } from './chargeState';
import { createChargeFixture, type ChargeScenario } from './chargeFixture';
import { browserChargeLease, createChargeRecovery, type RecoveryStorage } from './chargeRecovery';
import type { ChargeAccess } from './chargeModel';
import type { EventGuide } from './contracts';
import { grants, profiles, type ProfileId } from './fixtures';

/** Actor workspace outlives page mounts. Only recovery metadata is shared durably; Web Locks serialize cash work. */
export function createChargeWorkspace(storage: RecoveryStorage, source?: { event: (eventId: string, profileId: ProfileId) => EventGuide | Promise<EventGuide> }) {
  const actors = new Map<ProfileId, ReturnType<typeof createActor>>();
  function createActor(profileId: ProfileId) {
    const profile = profiles.find(p => p.id === profileId)!;
    let scenario: ChargeScenario = 'normal';
    const recovery = createChargeRecovery(profile.accountId, storage);
    const leases = new Set<ReturnType<typeof browserChargeLease>>();
    const controllers = new Map<string, ChargeController>(), listeners = new Set<() => void>();
    let snapshot: { locked: boolean; eventId?: string } = { locked: false };
    const access = (): ChargeAccess => ({
      authority: { accountId: profile.accountId, ownedEventIds: scenario === 'forbidden' ? [] : profile.ownedEventIds, grants: scenario === 'forbidden' ? [] : grants },
      authenticated: scenario !== 'auth-required', businessMfa: scenario !== 'mfa-required',
      online: scenario !== 'offline' && (typeof navigator === 'undefined' || navigator.onLine !== false), currentRevision: scenario !== 'update-required',
    });
    const notify = () => {
      let locked = false, eventId: string | undefined;
      try { const records = recovery.records(); locked = records.length > 0; eventId = records[0]?.eventId; } catch { locked = true; }
      const local = [...controllers.values()].map(c => c.getSnapshot()).find(s => s.locked && s.recoveryRecord);
      eventId = local?.recoveryRecord?.eventId ?? eventId;
      locked ||= [...controllers.values()].some(c => c.getSnapshot().locked || c.getSnapshot().busy);
      if (snapshot.locked !== locked || snapshot.eventId !== eventId) { snapshot = { locked, eventId }; for (const listener of listeners) listener(); }
    };
    const fixture = createChargeFixture(access, source ? { event: eventId => source.event(eventId, profileId) } : {});
    notify();
    return {
      fixture, access, getSnapshot: () => snapshot,
      subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
      setScenario(value: ChargeScenario) { scenario = value; fixture.setScenario(value); for (const c of controllers.values()) c.revalidate(); notify(); },
      async revalidate(reason: 'access' | 'lifecycle' | 'storage' = 'access') { await Promise.all([...controllers.values()].map(c => c.revalidate(reason))); notify(); },
      controller(eventId: string) {
        let controller = controllers.get(eventId);
        if (!controller) {
          const lease = browserChargeLease(profile.accountId); leases.add(lease);
          const controllerRecovery = createChargeRecovery(profile.accountId, storage, lease.held);
          controller = createChargeController({ actorId: profile.accountId, eventId, adapter: fixture.adapter, access, recovery: controllerRecovery, lease, changed: notify });
          controllers.set(eventId, controller); notify();
        }
        return controller;
      },
      dispose() { fixture.dispose(); for (const lease of leases) lease.release(); for (const c of controllers.values()) c.suspend(); },
    };
  }
  return {
    actor(profileId: ProfileId) { let actor = actors.get(profileId); if (!actor) { actor = createActor(profileId); actors.set(profileId, actor); } return actor; },
    dispose() { for (const actor of actors.values()) actor.dispose(); },
  };
}
export type ChargeActor = ReturnType<ReturnType<typeof createChargeWorkspace>['actor']>;
