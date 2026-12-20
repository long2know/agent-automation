-- Replace the inline check without dropping the referenced table or disabling foreign keys.
DROP INDEX managed_provider;
ALTER TABLE connections RENAME COLUMN managed TO previous_managed;
ALTER TABLE connections ADD COLUMN managed BOOLEAN NOT NULL DEFAULT false
  CHECK ((NOT managed OR (kind IN ('azure','ollama') AND visibility='private'))
    AND (kind <> 'ollama' OR managed));
UPDATE connections SET managed=true WHERE previous_managed;
ALTER TABLE connections DROP COLUMN previous_managed;
CREATE UNIQUE INDEX managed_provider ON connections(owner_id,kind) WHERE managed;
