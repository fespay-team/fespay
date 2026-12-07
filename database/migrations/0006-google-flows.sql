CREATE UNIQUE INDEX google_subject_unique ON auth.account("accountId") WHERE "providerId"='google';
CREATE TABLE auth.google_flows (
  id uuid PRIMARY KEY,
  state_hash text UNIQUE NOT NULL,
  intent text NOT NULL CHECK (intent IN ('LOGIN','REAUTHENTICATE','LINK')),
  binding text NOT NULL,
  account_id uuid REFERENCES public.accounts(id),
  session_ref text REFERENCES auth.session(id) ON DELETE CASCADE,
  return_path text NOT NULL,
  expires_at timestamptz NOT NULL,
  phase text NOT NULL DEFAULT 'STARTED' CHECK (phase IN ('STARTED','CLAIMED','VERIFIED')),
  verified_sub text,
  CHECK ((intent='LOGIN')=(session_ref IS NULL) AND (session_ref IS NULL)=(account_id IS NULL))
);
CREATE INDEX google_flows_expiry ON auth.google_flows(expires_at);
