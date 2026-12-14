import { randomUUID } from 'node:crypto';
import type { Context } from 'hono';

// Public defaults from x-client-policy-defaults in OpenAPI. This endpoint must work without a DB.
export const clientRevisions = {
  current_revision: 1,
  minimum_write_revision: 1,
} as const;

const policy = {
  ...clientRevisions,
  recovery_revision: 1,
  recovery_operations: [
    'cancelUnreceivedCharge', 'completeCashRefund', 'completeCharge', 'completeLoginChallenge',
    'handoverCashRefund', 'loginEmail', 'reauthenticateGoogle', 'reauthenticatePassword',
    'recordUnpostedChargeReturn', 'requestEmailVerification', 'requestPasswordReset', 'resetPassword',
    'resolveCashCase', 'revokeMySessions', 'startGoogleAuthentication', 'verifyEmail',
    'verifyMfaRecoveryCode', 'verifyMfaTotp',
  ],
};

export function getClientPolicy(c: Context) {
  if (new URL(c.req.url).searchParams.size) {
    return c.json({
      code: 'VALIDATION_ERROR', request_id: randomUUID(), retryable: false,
      message: 'この照会にパラメーターは指定できません。',
    }, 422);
  }
  return c.json({ ...policy, checked_at: new Date().toISOString() });
}
