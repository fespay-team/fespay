ALTER TABLE public.auth_contexts ADD COLUMN reauthenticated_at timestamptz,
  ADD COLUMN reauthentication_method text CHECK(reauthentication_method IN ('PASSWORD','GOOGLE'));
CREATE TABLE auth.login_challenges (
  id uuid PRIMARY KEY, binding text UNIQUE NOT NULL, account_id uuid NOT NULL REFERENCES public.accounts(id),
  expires_at timestamptz NOT NULL
);
CREATE INDEX login_challenges_account ON auth.login_challenges(account_id);
CREATE TABLE auth.factor_enrollments (
  id uuid PRIMARY KEY, account_id uuid UNIQUE NOT NULL REFERENCES public.accounts(id),
  session_ref text NOT NULL REFERENCES auth.session(id) ON DELETE CASCADE, secret text NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TABLE auth.factor_state (
  factor_id text PRIMARY KEY REFERENCES auth."twoFactor"(id) ON DELETE CASCADE,
  last_step bigint NOT NULL, recovery_hashes text[] NOT NULL
);
