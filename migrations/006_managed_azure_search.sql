ALTER TABLE connections ADD COLUMN managed boolean NOT NULL DEFAULT false
  CHECK (NOT managed OR (kind='azure' AND visibility='private'));
CREATE UNIQUE INDEX managed_provider ON connections(owner_id) WHERE managed;
CREATE TABLE search_usage (
  provider text NOT NULL,
  period text NOT NULL,
  attempts integer NOT NULL CHECK (attempts >= 0),
  PRIMARY KEY (provider,period)
);
