-- Restore reconciliation uses business UUIDs. Keep this journal independent of the provider identity.
CREATE TABLE public.account_deletions (
  account_id uuid PRIMARY KEY REFERENCES public.accounts(id),
  requested_at timestamptz NOT NULL,
  profile_due_at timestamptz NOT NULL,
  purged_at timestamptz,
  CHECK (profile_due_at >= requested_at)
);
CREATE INDEX account_deletions_due ON public.account_deletions(profile_due_at) WHERE purged_at IS NULL;
ALTER TABLE public.account_deletions ADD COLUMN review_after timestamptz;
CREATE TABLE public.profile_preservations (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES public.accounts(id),
  reason text NOT NULL CHECK (length(trim(reason))>0),
  review_at timestamptz NOT NULL,
  released_at timestamptz
);
CREATE INDEX account_profile_preservations ON public.profile_preservations(account_id) WHERE released_at IS NULL;
