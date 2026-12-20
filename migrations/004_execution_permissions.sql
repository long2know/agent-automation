ALTER TABLE connections ADD COLUMN access_revision integer;
UPDATE connections SET access_revision=revision;
ALTER TABLE connections ALTER COLUMN access_revision SET NOT NULL,
  ALTER COLUMN access_revision SET DEFAULT 1;

ALTER TABLE notifications ADD COLUMN channel_revision integer;
-- A legacy queued delivery has no evidence of its originally approved target.
UPDATE notifications SET status='failed',error='Review the destination before resending'
  WHERE channel_id IS NOT NULL AND status='pending';

ALTER TABLE tool_invocations ADD COLUMN effect text,
  ADD COLUMN resumable boolean NOT NULL DEFAULT false;

CREATE TABLE completion_occurrences (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users,
  automation_id uuid NOT NULL,
  after_id uuid NOT NULL,
  source_execution_id uuid NOT NULL,
  ancestry uuid[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (owner_id,automation_id) REFERENCES automations(owner_id,id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id,after_id) REFERENCES automations(owner_id,id) ON DELETE CASCADE,
  UNIQUE(automation_id,source_execution_id)
);
CREATE INDEX completion_backlog ON completion_occurrences(automation_id,id);
