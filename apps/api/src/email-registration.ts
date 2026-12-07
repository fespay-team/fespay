import { randomUUID } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { dictionary } from '@zxcvbn-ts/language-common';
import { Kysely, PostgresDialect, sql } from 'kysely';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { createAuth } from './auth.js';
import { ApiError } from './http-input.js';

const registrationTermsVersion = '1';
const commonPasswords = new Set(dictionary['passwords-common']);
export const newPassword = z.string().refine(value => {
    const length = [...value].length;
    return (
      length >= 15 && length <= 128 &&
      !commonPasswords.has(value.toLowerCase()) && !/^(.)\1+$/su.test(value)
    );
  });
const registration = z.strictObject({
  email: z.email().max(254),
  password: newPassword,
  display_name: z.string().regex(/^[^\x00-\x1f\x7f]+$/u).refine(value => [...value].length <= 40),
  terms_version: z.string().regex(/^[1-9][0-9]*$/),
  accepted: z.literal(true),
});

// Roll back a newly created provider user if its email already belongs to a business profile.
class ExistingProfile extends Error {}

export function createEmailRegistration(auth: ReturnType<typeof createAuth>, pool: Pool) {
  const db = new Kysely({ dialect: new PostgresDialect({ pool }) });
  return async (body: Record<string, unknown>, requestId: string) => {
    const input = registration.safeParse(body);
    if (!input.success) throw new ApiError('VALIDATION_ERROR', 422);
    const { email: address, password, display_name: name, terms_version } = input.data;
    if (terms_version !== registrationTermsVersion) throw new ApiError('TERMS_VERSION_MISMATCH', 409);
    const email = address.toLowerCase();
    try {
      const context = await auth.$context;
      // Schema introspection needs its own connection and is cached by the shared adapter.
      await context.checkSchema?.();
      await db.transaction().execute(async tx => {
        // Serialize registrations before Better Auth checks for duplicate identities.
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${email}, 13))`.execute(tx);
        // Pin provider writes to this same transaction. Delivery starts from the committed outbox.
        const scoped = betterAuth({
          ...auth.options,
          database: { db: tx, type: 'postgres', schemaName: 'auth', transaction: false },
          emailVerification: { ...auth.options.emailVerification, sendOnSignUp: false },
          advanced: { ...auth.options.advanced, database: { validateSchema: false } },
          logger: { disabled: true },
          telemetry: { enabled: false },
        });
        const { user } = await scoped.api.signUpEmail({ body: { email, password, name } });
        const id = randomUUID();
        // Existing identities receive a synthetic Better Auth id. Only a persisted user can be linked.
        const linked = await sql`INSERT INTO public.accounts(id, auth_user_ref)
          SELECT ${id}, u.id FROM auth."user" u WHERE u.id = ${user.id} AND u.email = ${email}
          RETURNING id`.execute(tx);
        if (!linked.rows.length) return;
        const profile = await sql`INSERT INTO public.account_profiles(id, account_id, email, display_name)
          VALUES (gen_random_uuid(), ${id}, ${user.email}, ${name})
          ON CONFLICT (email) DO NOTHING RETURNING id`.execute(tx);
        if (!profile.rows.length) throw new ExistingProfile();
        await sql`INSERT INTO public.audit(id, action, target_type, target_id, safe_changes, request_id)
          VALUES (gen_random_uuid(), 'EMAIL_REGISTRATION_ACCEPTED', 'ACCOUNT', ${id},
                  ${JSON.stringify({ terms_version, accepted: true })}::jsonb, ${requestId})`.execute(tx);
        const job = randomUUID();
        await sql`INSERT INTO public.outbox(id, aggregate_type, aggregate_id, event_type, payload)
          VALUES (${job}, 'ACCOUNT', ${id}, 'EMAIL_VERIFICATION_REQUESTED', '{}')`.execute(tx);
        await sql`INSERT INTO auth.mail_actions(job_id,account_id,email,purpose,expires_at)
          VALUES (${job},${id},${email},'VERIFY',clock_timestamp()+interval '24 hours')`.execute(tx);
      });
    } catch (error) {
      if (error instanceof ExistingProfile) return;
      throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
    }
  };
}
