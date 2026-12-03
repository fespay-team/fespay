import type { Pool } from 'pg';
import type { createAuth } from './auth.js';
import { ApiError } from './http-input.js';

export function createPrivateEventAccess(auth: ReturnType<typeof createAuth>, pool: Pool) {
  return async (headers: Headers, eventId: string): Promise<boolean> => {
    let session;
    try {
      session = await auth.api.getSession({
        headers,
        query: { disableCookieCache: true, disableRefresh: true },
      });
    } catch {
      throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
    }
    if (!session?.user.emailVerified) return false;
    try {
      const result = await pool.query(
        `SELECT 1
           FROM public.events e
           JOIN public.accounts a ON a.id=e.owner_account_id
           JOIN auth.session s ON s.id=$3 AND s."userId"=$2
                AND s."expiresAt">clock_timestamp()
                AND s."updatedAt">clock_timestamp()-interval '7 days'
                AND s."createdAt">clock_timestamp()-interval '30 days'
           JOIN auth."user" u ON u.id=s."userId" AND u."emailVerified"=true
           LEFT JOIN public.auth_contexts ac ON ac.auth_session_ref=s.id
          WHERE e.id=$1::uuid AND a.auth_user_ref=$2 AND a.status='ACTIVE'
            AND (ac.id IS NULL OR (ac.account_id=a.id AND ac.revoked_at IS NULL))`,
        [eventId, session.user.id, session.session.id],
      );
      return result.rowCount === 1;
    } catch {
      throw new ApiError('DB_UNAVAILABLE', 503, true);
    }
  };
}
