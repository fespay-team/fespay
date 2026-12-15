import type { SessionApi } from './session-api.js';
import { ApiError } from './http-input.js';
import type { PoolClient } from 'pg';

export type EventSettingsAccess = <T>(
  headers: Headers,
  eventId: string,
  action: (client: PoolClient) => Promise<T>,
) => Promise<{ value: T; cookie: string } | null>;

export type EventMutationAccess = {
  create: <T>(headers: Headers, origin: string | undefined, csrfToken: string | undefined,
    action: (client: PoolClient, accountId: string, now: number) => Promise<T>) => Promise<{ value: T; cookie: string } | null>;
  updateSettings: <T>(headers: Headers, eventId: string, origin: string | undefined, csrfToken: string | undefined,
    action: (client: PoolClient, accountId: string, now: number, requirePrivilegedMfa: () => void) => Promise<T>) => Promise<{ value: T; cookie: string } | null>;
};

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

export function createEventSettingsAccess(sessionApi: SessionApi) {
  const access: EventSettingsAccess = <T>(
    headers: Headers,
    eventId: string,
    action: (client: PoolClient) => Promise<T>,
  ) => sessionApi.withEventSettingsAccess(headers, eventId, (client) => action(client));
  return access;
}

export function createEventMutationAccess(sessionApi: SessionApi): EventMutationAccess {
  return {
    create: (headers, origin, csrfToken, action) =>
      sessionApi.withVerifiedAccountMutation(headers, origin, csrfToken, action),
    updateSettings: (headers, eventId, origin, csrfToken, action) =>
      sessionApi.withOwnerSettingsMutation(headers, eventId, origin, csrfToken, action),
  };
}
