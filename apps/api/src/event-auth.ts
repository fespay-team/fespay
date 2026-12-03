import type { SessionApi } from './session-api.js';
import { ApiError } from './http-input.js';

export function createPrivateEventAccess(sessionApi: SessionApi) {
  return async (headers: Headers, eventId: string, afterAuthorization: () => void) => {
    let authorized = false;
    try {
      return (await sessionApi.authorizeOwnerEvent(headers, eventId, () => {
        authorized = true;
        afterAuthorization();
      })) ?? false;
    } catch (error) {
      // A query validation error raised after owner authorization remains 422.
      // Authentication/qualification failures are deliberately indistinguishable
      // from an absent private resource; dependency failures remain visible as 503.
      if (!authorized && error instanceof ApiError && (
        error.status === 401 || error.status === 403 ||
        (error.status === 422 && error.code === 'VALIDATION_ERROR')
      )) return false;
      throw error;
    }
  };
}
