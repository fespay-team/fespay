CREATE TABLE auth.mail_actions (
  job_id uuid PRIMARY KEY REFERENCES public.outbox(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES public.accounts(id),
  purpose text NOT NULL CHECK (purpose IN ('VERIFY','RESET')),
  email text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE INDEX mail_actions_account ON auth.mail_actions(account_id, purpose);
INSERT INTO auth.mail_actions(job_id,account_id,purpose,email,expires_at)
SELECT o.id,a.id,'VERIFY',u.email,o.created_at + interval '24 hours'
FROM public.outbox o JOIN public.accounts a ON a.id=o.aggregate_id
JOIN auth."user" u ON u.id=a.auth_user_ref
WHERE o.event_type='EMAIL_VERIFICATION_REQUESTED' AND NOT u."emailVerified";
CREATE TABLE auth.attempt_limits (
  key text PRIMARY KEY,
  attempts timestamptz[] NOT NULL DEFAULT '{}',
  expires_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX attempt_limits_expiry ON auth.attempt_limits(expires_at);
