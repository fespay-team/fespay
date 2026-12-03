import type { EventGuide, EventSettings, Shop } from './contracts';
import { createSettingsFixture, type EventSettingsAdapter } from './settingsAdapter';
import { guideDraft, settingsDraft, updateGuideBody, updateSettingsBody, type GuideDraft, type SettingsDraft } from './settingsModel';
import type { ProfileId } from './fixtures';
import { createManagementSection } from './commandState';
export type { SettingsSectionState } from './commandState';

export function createEventSettingsEditor(adapter: EventSettingsAdapter, eventId: string, canEdit: () => boolean) {
  return {
    guide: createManagementSection<EventGuide, GuideDraft, ReturnType<typeof updateGuideBody>>({ eventId, resourceType: 'event', canEdit, resourceId: r => r.event_id,
      recover: key => adapter.getMyTransactionResultByKey(eventId, 'updateEventGuide', key, new AbortController().signal),
      read: () => adapter.getEventGuide(eventId, new AbortController().signal), draft: guideDraft, body: (d, r) => updateGuideBody(d, r!.version),
      write: (body, key) => adapter.updateEventGuide(eventId, body, key, new AbortController().signal) }),
    settings: createManagementSection<EventSettings, SettingsDraft, ReturnType<typeof updateSettingsBody>>({ eventId, resourceType: 'settings', canEdit, resourceId: r => r.settings_id,
      recover: key => adapter.getMyTransactionResultByKey(eventId, 'updateEventSettings', key, new AbortController().signal),
      read: () => adapter.getEventSettings(eventId, new AbortController().signal), draft: settingsDraft, body: (d, r) => updateSettingsBody(d, r!),
      write: (body, key) => adapter.updateEventSettings(eventId, body, key, new AbortController().signal) }),
  };
}
export type EventSettingsEditor = ReturnType<typeof createEventSettingsEditor>;
/** One in-memory editing session per actor/event; navigation does not erase pending work. */
export function createSettingsWorkspace(profileId: ProfileId, shops?: Shop[]) {
  const fixture = createSettingsFixture(profileId, shops);
  const editors = new Map<string, { editor: EventSettingsEditor; permission: { canEdit: () => boolean } }>();
  return { fixture, editor(eventId: string, canEdit: () => boolean) {
    let entry = editors.get(eventId);
    if (!entry) {
      const permission = { canEdit };
      entry = { editor: createEventSettingsEditor(fixture.adapter, eventId, () => permission.canEdit()), permission };
      editors.set(eventId, entry);
    }
    entry.permission.canEdit = canEdit;
    return entry.editor;
  } };
}
export type SettingsWorkspace = ReturnType<typeof createSettingsWorkspace>;
