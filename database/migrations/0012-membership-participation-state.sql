-- Keep this migration transactional. Ambiguous legacy memberships stop the rollout.
BEGIN;
LOCK TABLE public.memberships IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.wallets IN SHARE MODE;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.memberships m
    LEFT JOIN public.wallets w ON w.event_id=m.event_id AND w.account_id=m.account_id
    WHERE w.id IS NULL
  ) THEN
    RAISE EXCEPTION 'Cannot infer general participation for a membership without a wallet'
      USING ERRCODE = '23514';
  END IF;
END
$$;
ALTER TABLE public.memberships ADD COLUMN participant_joined_at timestamptz;
-- A legacy wallet proves that membership represented general participation;
-- joined_at remains the historical membership-creation timestamp.
UPDATE public.memberships m SET participant_joined_at=m.joined_at
FROM public.wallets w WHERE w.event_id=m.event_id AND w.account_id=m.account_id;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.memberships WHERE participant_joined_at IS NULL) THEN
    RAISE EXCEPTION 'Legacy participation timestamp migration did not cover every membership'
      USING ERRCODE = '23514';
  END IF;
END
$$;
COMMIT;
