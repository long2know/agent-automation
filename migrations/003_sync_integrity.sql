CREATE TABLE sync_cursors (
  owner_id uuid NOT NULL REFERENCES users,
  automation_id uuid,
  scope text NOT NULL,
  watermark timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (owner_id,automation_id,scope),
  FOREIGN KEY (owner_id,automation_id) REFERENCES automations(owner_id,id) ON DELETE CASCADE
);

-- Retain conflicting evidence but never use ambiguous identifiers as an import confirmation.
WITH claims AS (
  SELECT id,
    job_id IS NOT NULL AND count(*) OVER (PARTITION BY owner_id,destination_account,lower(job_id)) > 1 AS job_conflict,
    activity_id IS NOT NULL AND count(*) OVER (PARTITION BY owner_id,destination_account,lower(activity_id)) > 1 AS activity_conflict
  FROM sync_records WHERE status <> 'needs_reconciliation'
)
UPDATE sync_records r SET status='needs_reconciliation',updated_at=now(),
  error='Conflicting historical destination identifiers'
FROM claims c WHERE r.id=c.id AND (c.job_conflict OR c.activity_conflict);

CREATE UNIQUE INDEX sync_job_claim ON sync_records(owner_id,destination_account,lower(job_id))
  WHERE job_id IS NOT NULL AND status <> 'needs_reconciliation';
CREATE UNIQUE INDEX sync_activity_claim ON sync_records(owner_id,destination_account,lower(activity_id))
  WHERE activity_id IS NOT NULL AND status <> 'needs_reconciliation';
