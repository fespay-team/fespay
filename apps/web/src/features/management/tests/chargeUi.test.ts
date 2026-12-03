import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReceptionChargePage } from '../pages/ReceptionCharge';
import { createChargeWorkspace, type ChargeActor } from '../chargeWorkspace';
import { events, eventIds } from '../fixtures';
import { ContextSelectors } from '../components/ContextSelectors';
import { ManagementLayout } from '../components/ManagementLayout';
import { chargeSetup, memoryStorage } from './chargeSupport';

test('SSR shows M04 fixture boundaries and hides original keys/tokens once a request exists; checking never claims noncommit', async t => {
  const f = chargeSetup(t); const token = await f.prepare(); await f.receive(); f.fixture.setScenario('unknown'); await f.controller.complete(); await f.controller.refresh();
  const actor: ChargeActor = { fixture: f.fixture, access: () => f.access, controller: () => f.controller,
    getSnapshot: () => ({ locked: f.controller.getSnapshot().locked }), subscribe: f.controller.subscribe, setScenario: f.fixture.setScenario, revalidate: f.controller.revalidate, dispose: f.controller.suspend };
  const html = renderToStaticMarkup(createElement(ReceptionChargePage, { event: events[0], actor }));
  assert.match(html, /元要求を確認中/); assert.doesNotMatch(html, /準備済み・付与前/);
  assert.match(html, /未成立・現金未受領は推測しません/);
  assert.ok(!html.includes(token)); assert.ok(!html.includes(f.recovery.records()[0].key!));
  assert.match(html, /受領確認済み/); assert.match(html, /<fieldset[^>]*disabled=""/);
});

test('navigation and selector locks are separate from unimplemented screens and preserve accessible labels', () => {
  const html = renderToStaticMarkup(createElement(ManagementLayout, { navigation: [{ id: 'M04', label: '受付', available: true }, { id: 'M02', label: 'イベント設定', available: true }],
    activeId: 'M04', interactionLocked: true, onNavigate: () => {}, selectors: createElement(ContextSelectors, { events, ownedEventIds: eventIds, eventId: eventIds[0], shops: [], shopId: null,
      loading: false, interactionLocked: true, onEventChange: () => {}, onShopChange: () => {} }), children: '処理を保持' }));
  assert.match(html, /<select id="management-event"[^>]*disabled=""/);
  assert.match(html, /disabled=""[^>]*>[\s\S]*?イベント設定/); assert.doesNotMatch(html, /未実装/);
});

test('actor workspaces use independent same-name Web Locks; a rejected other-event attempt cannot release the active lock', async t => {
  const original = Object.getOwnPropertyDescriptor(navigator, 'locks'), held = new Set<string>();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    async request(name: string, _options: unknown, callback: (lock: object | null) => Promise<void>) {
      if (held.has(name)) { await callback(null); return; }
      held.add(name); try { await callback({}); } finally { held.delete(name); }
    },
  } });
  t.after(() => { if (original) Object.defineProperty(navigator, 'locks', original); else Reflect.deleteProperty(navigator, 'locks'); });
  const workspace = createChargeWorkspace(memoryStorage()); t.after(() => workspace.dispose());
  const actor = workspace.actor('owner'), first = actor.controller(eventIds[0]), other = actor.controller(eventIds[1]);
  first.edit(await actor.fixture.issueFixtureToken(eventIds[0]), '1000'); await first.resolve(); await first.prepare(); assert.equal(held.size, 1);
  other.edit(await actor.fixture.issueFixtureToken(eventIds[1]), '1000'); await other.resolve(); await other.prepare();
  assert.match(other.getSnapshot().message, /別タブ/); assert.equal(held.size, 1); assert.equal(actor.fixture.inspect().writes, 1);
  const separate = workspace.actor('owner-staff'), c = separate.controller(eventIds[0]);
  c.edit(await separate.fixture.issueFixtureToken(eventIds[0]), '700'); await c.resolve(); await c.prepare();
  assert.equal(held.size, 2); assert.equal(c.getSnapshot().charge?.amount, '700'); assert.notEqual(c.getSnapshot().charge?.charge_id, first.getSnapshot().charge?.charge_id);
});

test('an environment without Web Locks may preview a fixture QR but cannot persist or send a cash command', async t => {
  const original = Object.getOwnPropertyDescriptor(navigator, 'locks');
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  t.after(() => { if (original) Object.defineProperty(navigator, 'locks', original); else Reflect.deleteProperty(navigator, 'locks'); });
  const storage = memoryStorage(), workspace = createChargeWorkspace(storage); t.after(() => workspace.dispose());
  const actor = workspace.actor('owner'), c = actor.controller(eventIds[0]);
  c.edit(await actor.fixture.issueFixtureToken(eventIds[0]), '1000'); await c.resolve(); await c.prepare();
  assert.equal(actor.fixture.inspect().writes, 0); assert.equal(c.getSnapshot().records.length, 0);
  assert.match(c.getSnapshot().message, /排他を利用できません/); assert.equal(storage.data.size, 0);
});
