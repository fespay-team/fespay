CREATE TABLE auth.preauth_retirements (
  binding text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
CREATE INDEX preauth_retirements_expiry ON auth.preauth_retirements(expires_at);
