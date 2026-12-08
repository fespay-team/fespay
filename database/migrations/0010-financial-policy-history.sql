-- Keep the transaction runner's locks through the baseline copy and the
-- installation of the constraints, including when upgrading a populated DB.
ALTER TABLE public.event_settings ADD COLUMN financial_policy_version positive_version;
ALTER TABLE public.transactions ADD COLUMN financial_policy_version positive_version;

-- Extract only the financial fields. Keep datetime strings exactly as stored
-- (legacy JSONB may include offsets and sub-microsecond fractions).
-- An incomplete source has no usable snapshot; never substitute today's defaults.
CREATE FUNCTION public.financial_policy_snapshot(settings jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  WITH fields(key, kind) AS (VALUES
    ('charge_window', 'window'), ('payment_window', 'window'), ('transfer_window', 'window'),
    ('transfer_enabled', 'boolean'), ('cash_refund_enabled', 'boolean'),
    ('cash_refund_window', 'window'), ('cash_refund_location', 'string'), ('cash_refund_contact', 'contact'),
    ('settlement_cash_refund_window', 'window'), ('settlement_cash_refund_location', 'string'),
    ('settlement_cash_refund_contact', 'contact'), ('expiration_at', 'nullable_string'), ('expiration_terms', 'string')
  ), projected AS (
    SELECT key, CASE kind
      WHEN 'window' THEN
        CASE WHEN jsonb_typeof(value->'starts_at') = 'string' AND jsonb_typeof(value->'ends_at') = 'string'
          THEN jsonb_build_object('starts_at', value->'starts_at', 'ends_at', value->'ends_at') END
      WHEN 'contact' THEN
        CASE WHEN jsonb_typeof(value) = 'object' AND value ?| ARRAY['verified_email','https_url']
          AND (NOT value ? 'verified_email' OR jsonb_typeof(value->'verified_email') = 'string')
          AND (NOT value ? 'https_url' OR jsonb_typeof(value->'https_url') = 'string')
          THEN jsonb_strip_nulls(jsonb_build_object('verified_email', value->'verified_email', 'https_url', value->'https_url')) END
      WHEN 'nullable_string' THEN CASE WHEN jsonb_typeof(value) IN ('null','string') THEN value END
      ELSE CASE WHEN jsonb_typeof(value) = kind THEN value END
    END AS field_value
    FROM fields CROSS JOIN LATERAL (SELECT settings->key AS value) source
  )
  SELECT jsonb_object_agg(key, field_value) FROM projected HAVING count(field_value) = count(*)
$$;

CREATE TABLE public.event_financial_policy_versions (
  event_id uuid NOT NULL REFERENCES public.events(id) ON DELETE RESTRICT,
  version positive_version NOT NULL,
  conditions jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  recorded_by uuid REFERENCES public.accounts(id) ON DELETE RESTRICT,
  reason text NOT NULL CHECK (reason ~ '[^[:space:]]'),
  PRIMARY KEY (event_id, version),
  CHECK ((conditions = public.financial_policy_snapshot(conditions)) IS TRUE)
);
CREATE TRIGGER event_financial_policy_versions_immutable
  BEFORE UPDATE OR DELETE ON public.event_financial_policy_versions
  FOR EACH ROW EXECUTE FUNCTION public.reject_history_mutation();

-- The migration observes current settings. It cannot identify the author or
-- effective version of a historical charge from a timestamp or first_charge_at.
WITH baseline AS (
  INSERT INTO public.event_financial_policy_versions (event_id, version, conditions, reason)
  SELECT es.event_id, 1, snapshot.conditions, '0010: 移行時の現行設定'
  FROM public.event_settings es
  CROSS JOIN LATERAL (SELECT public.financial_policy_snapshot(es.settings) AS conditions) snapshot
  WHERE snapshot.conditions IS NOT NULL
  RETURNING event_id, version
)
UPDATE public.event_settings es SET financial_policy_version = baseline.version
FROM baseline WHERE es.event_id = baseline.event_id;

-- NOT VALID preserves unresolved legacy rows but enforces each new write,
-- including writes from the normal application role.
ALTER TABLE public.event_financial_policy_versions ADD CONSTRAINT financial_policy_author_required
  CHECK (recorded_by IS NOT NULL) NOT VALID;
ALTER TABLE public.event_settings
  ADD CONSTRAINT event_settings_financial_policy_fk FOREIGN KEY (event_id, financial_policy_version)
    REFERENCES public.event_financial_policy_versions(event_id, version) ON DELETE RESTRICT,
  ADD CONSTRAINT event_settings_financial_policy_required CHECK (financial_policy_version IS NOT NULL) NOT VALID;
ALTER TABLE public.transactions
  ADD CONSTRAINT transactions_financial_policy_fk FOREIGN KEY (event_id, financial_policy_version)
    REFERENCES public.event_financial_policy_versions(event_id, version) ON DELETE RESTRICT,
  ADD CONSTRAINT charge_financial_policy_required CHECK (type <> 'CHARGE' OR financial_policy_version IS NOT NULL) NOT VALID;

-- Settings still serve the public guide. Prevent their financial subset
-- from drifting away from the history row that completeCharge will reference.
CREATE FUNCTION public.check_event_financial_policy() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  expected_conditions jsonb;
BEGIN
  SELECT p.conditions INTO expected_conditions FROM public.event_financial_policy_versions p
  WHERE p.event_id = NEW.event_id AND p.version = NEW.financial_policy_version;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'settings require an existing financial policy version' USING ERRCODE = '23503';
  END IF;
  IF expected_conditions IS DISTINCT FROM public.financial_policy_snapshot(NEW.settings) THEN
    RAISE EXCEPTION 'settings differ from financial policy version' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER event_settings_match_financial_policy
  BEFORE INSERT OR UPDATE OF event_id, settings, financial_policy_version ON public.event_settings
  FOR EACH ROW WHEN (NEW.financial_policy_version IS NOT NULL)
  EXECUTE FUNCTION public.check_event_financial_policy();
