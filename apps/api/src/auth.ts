import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { randomUUID } from 'node:crypto';
import { twoFactor } from 'better-auth/plugins';
import { PostgresDialect } from 'kysely';
import type { Pool } from 'pg';
import { passwordHasher } from './password.js';
import type { Config } from './config.js';

// Internal provider. Only FesPay adapters mount public contracts.
export function createAuth(
  config: Config,
  pool: Pool,
  deliverVerificationEmail?: (message: { email: string; url: string }) => Promise<void>,
) {
  return betterAuth({
    appName: 'FesPay',
    baseURL: config.origin,
    secret: config.secret,
    database: { dialect: new PostgresDialect({ pool }), type: 'postgres', schemaName: 'auth' },
    trustedOrigins: [config.origin],
    hooks: {
      before: createAuthMiddleware(async ({ body }) => {
        for (const value of [body?.password, body?.newPassword, body?.currentPassword]) {
          if (typeof value === 'string' && [...value].length > 128)
            throw new APIError('BAD_REQUEST', { code: 'PASSWORD_TOO_LONG', message: 'Password too long' });
        }
      }),
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      minPasswordLength: 15,
      // The provider counts UTF-16 units. The public adapter counts 128 code points.
      maxPasswordLength: 256,
      password: passwordHasher,
    },
    emailVerification: {
      sendOnSignUp: true,
      expiresIn: 86400,
      sendVerificationEmail: async ({ user, url }) => {
        if (!deliverVerificationEmail) throw new Error('Verification delivery is not configured');
        await deliverVerificationEmail({ email: user.email, url });
      },
    },
    account: {
      accountLinking: { enabled: true, disableImplicitLinking: true },
      additionalFields: {
        fespayIdentityId: {
          type: 'string',
          required: true,
          input: false,
          returned: false,
          unique: true,
          defaultValue: () => randomUUID(),
        },
      },
    },
    session: { expiresIn: 7 * 86400, cookieCache: { enabled: false } },
    advanced: {
      // 1.7.7 prepends __Secure- even to a custom __Host- name. Disable
      // automatic naming, while explicitly keeping every cookie Secure.
      useSecureCookies: false,
      defaultCookieAttributes: { secure: true, httpOnly: true, sameSite: 'lax', path: '/' },
      cookies: {
        session_token: {
          name: '__Host-fespay.session',
          attributes: { secure: true, httpOnly: true, sameSite: 'lax', path: '/' },
        },
      },
    },
    socialProviders:
      config.googleClientId && config.googleClientSecret
        ? {
            google: { clientId: config.googleClientId, clientSecret: config.googleClientSecret },
          }
        : {},
    plugins: [twoFactor({ issuer: 'FesPay', allowPasswordless: true })],
  });
}
