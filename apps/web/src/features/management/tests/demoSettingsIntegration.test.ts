import assert from 'node:assert/strict';
import test from 'node:test';
import { canSelectSettingsScenario } from '../demoSettings';
import { settingsScenarios } from '../settingsAdapter';
import { createSettingsWorkspace } from '../settingsState';
import { chargeSetup } from './chargeSupport';
import { registerHarness } from './registerSupport';

for (const [label, charge, register] of [
  ['unlocked', false, false], ['M04', true, false], ['M05', false, true], ['M04 and M05', true, true],
] as const) {
  test(`M02 fixture selection with ${label} checks every source and destination`, () => {
    for (const [current] of settingsScenarios) {
      const allowed = settingsScenarios.map(([id]) => id)
        .filter(next => canSelectSettingsScenario(current, next, charge, register));
      assert.deepEqual(allowed, label === 'unlocked' ? settingsScenarios.map(([id]) => id)
        : current === 'load-error' ? ['success'] : [], current);
    }
  });
}

test('M02 recovery preserves received M04 cash and the concurrent M05 request across independent locks', async t => {
  const settings = createSettingsWorkspace('owner').fixture;
  const charge = chargeSetup(t, false), payment = registerHarness();
  await charge.prepare();
  await charge.receive();
  const request = await payment.create();
  const [cash] = charge.recovery.records(), [journal] = payment.recovery.records();
  assert.ok(cash.chargeId && cash.key && journal.key && journal.requestId === request.payment_request_id);
  const context = payment.adapter.context;
  payment.adapter.context = async () => ({ ...await context(), event: settings.getChargeEvent(payment.scope.eventId) });
  settings.setScenario('load-error');
  await payment.c.refresh();
  assert.equal(payment.c.getSnapshot().validated, false);
  assert.equal(payment.c.getSnapshot().error, 'DEPENDENCY_UNAVAILABLE');
  const allowed = () => canSelectSettingsScenario(settings.getScenario(), 'success',
    charge.controller.getSnapshot().locked, payment.c.getSnapshot().locked);
  assert.equal(allowed(), true);
  settings.setScenario('success');
  assert.equal(allowed(), false);
  await payment.c.refresh();
  await charge.controller.refresh();
  assert.equal(charge.controller.getSnapshot().cash, 'received');
  assert.equal(charge.controller.getSnapshot().charge?.charge_id, cash.chargeId);
  assert.deepEqual(charge.recovery.records(), [cash]);
  assert.equal(payment.c.getSnapshot().validated, true);
  assert.equal(payment.c.getSnapshot().request?.payment_request_id, request.payment_request_id);
  assert.deepEqual(payment.recovery.records(), [journal]);
  assert.equal(payment.sends(), 1);
  assert.equal(charge.fixture.inspect().writes, 1);
  assert.equal(charge.fixture.inspect().transactions.length, 0);
  assert.equal(payment.server.inspect().transactions.length, 0);
  charge.controller.review(true);
  await charge.controller.complete();
  assert.equal(charge.controller.getSnapshot().locked, false);
  await payment.c.refresh();
  assert.equal(payment.c.getSnapshot().locked, true);
  assert.deepEqual(payment.recovery.records(), [journal]);
  assert.equal(payment.sends(), 1);
});
