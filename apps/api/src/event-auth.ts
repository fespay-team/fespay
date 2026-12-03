import type { SessionApi } from './session-api.js';

export function createPrivateEventAccess(sessionApi: SessionApi) {
  return async (headers: Headers, eventId: string, afterAuthorization: () => void) =>
    (await sessionApi.authorizeOwnerEvent(headers, eventId, afterAuthorization)) ?? false;
}
