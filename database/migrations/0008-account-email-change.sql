ALTER TABLE auth.mail_actions DROP CONSTRAINT mail_actions_purpose_check;
ALTER TABLE auth.mail_actions ADD COLUMN new_email text,
  ADD CONSTRAINT mail_actions_purpose_check CHECK (purpose IN ('VERIFY','RESET','CHANGE','NOTICE')),
  ADD CHECK ((purpose IN ('CHANGE','NOTICE')) = (new_email IS NOT NULL));
