import type { TestContext } from 'node:test';
import { createChargeController } from '../chargeState';
import { createChargeFixture } from '../chargeFixture';
import { createChargeRecovery, type ChargeLease, type RecoveryStorage } from '../chargeRecovery';
import type { ChargeAccess } from '../chargeModel';
import { checkedAt, eventIds, grants, profiles } from '../fixtures';
export function memoryStorage() {
  const data = new Map<string, string>();
  return { data, getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); }, keys: () => [...data.keys()] };
}
export function leasePool() {
  const held = new Set<string>();
  return (actor: string): ChargeLease => {
    let mine = false;
    return { async claim() { if (mine) return true; if (held.has(actor)) return false; held.add(actor); mine = true; return true; }, release() { if (mine) held.delete(actor); mine = false; }, held: () => mine };
  };
}
export function chargeSetup(t: TestContext, subscribe = true) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let elapsed = 10000, wall = 1000000, server = Date.parse(checkedAt);
  t.mock.method(performance, 'now', () => elapsed); t.mock.method(Date, 'now', () => wall);
  const profile = profiles.find(p => p.id === 'owner')!;
  const access: ChargeAccess = { authority: { accountId: profile.accountId, ownedEventIds: profile.ownedEventIds, grants },
    authenticated: true, businessMfa: true, online: true, currentRevision: true };
  const fixture = createChargeFixture(() => access, { now: () => server, autoSettle: false });
  const storage = memoryStorage(), recovery = createChargeRecovery(profile.accountId, storage), pool = leasePool();
  const leases: ChargeLease[] = [];
  const build = (e = eventIds[0], targetStorage: RecoveryStorage = storage, foreground?: () => boolean) => {
    const lease = pool(profile.accountId); leases.push(lease);
    return createChargeController({ actorId: profile.accountId, eventId: e, adapter: fixture.adapter, access: () => access,
      recovery: createChargeRecovery(profile.accountId, targetStorage, lease.held), lease, foreground });
  };
  const controller = build();
  if (subscribe) t.after(controller.subscribe(() => {}));
  t.after(() => { fixture.dispose(); for (const lease of leases) lease.release(); });
  const prepare = async (amount = '1000') => {
    const token = await fixture.issueFixtureToken(eventIds[0]); controller.edit(token, amount); await controller.resolve(); await controller.prepare(); return token;
  };
  const receive = async () => { controller.review(true); await controller.observeCash('received'); };
  return { access, fixture, storage, recovery, pool, leases, controller, build, prepare, receive,
    advance(ms: number) { elapsed += ms; server += ms; t.mock.timers.tick(ms); },
    elapse(ms: number) { elapsed += ms; }, tick(ms: number) { t.mock.timers.tick(ms); },
    wall(value: number) { wall = value; }, server(value: number) { server = value; }, now: () => elapsed };
}
