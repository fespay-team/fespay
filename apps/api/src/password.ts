import { hashPassword, verifyPassword } from 'better-auth/crypto';

// Better Auth 1.7.7 normalizes its scrypt input to NFKC. Encoding the exact
// UTF-8 bytes first preserves the password the user supplied.
const prefix = 'fespay-utf8-v1$';
const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64');

export const passwordHasher = {
  async hash(password: string) {
    return prefix + await hashPassword(encode(password));
  },
  verify({ hash, password }: { hash: string; password: string }) {
    return hash.startsWith(prefix)
      ? verifyPassword({ hash: hash.slice(prefix.length), password: encode(password) })
      : verifyPassword({ hash, password }); // Credentials created before the public adapter.
  },
};
