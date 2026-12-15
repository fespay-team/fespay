import type { SettingsScenario } from './settingsAdapter';

// A pending charge or payment may need the committed settings to become readable again.
export function canSelectSettingsScenario(
  current: SettingsScenario, next: SettingsScenario, chargeLocked: boolean, registerLocked: boolean,
) {
  return (!chargeLocked && !registerLocked) || (current === 'load-error' && next === 'success');
}
