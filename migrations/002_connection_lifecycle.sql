ALTER TABLE connections
  ADD COLUMN deleted_at timestamptz,
  DROP CONSTRAINT connections_status_check,
  ADD CHECK (status IN ('unverified','connected','authorization','error','disconnecting','disconnected')),
  ADD CHECK (deleted_at IS NULL OR (status='disconnected' AND config='{}'::jsonb));

-- Export sources are private. A destination can also be an explicitly granted account.
ALTER TABLE activity_files
  DROP CONSTRAINT activity_files_source_id_fkey,
  ADD FOREIGN KEY (owner_id,source_id) REFERENCES connections(owner_id,id);
ALTER TABLE sync_records
  DROP CONSTRAINT sync_records_source_id_fkey,
  DROP CONSTRAINT sync_records_automation_id_fkey,
  DROP CONSTRAINT sync_records_execution_id_fkey,
  ADD FOREIGN KEY (owner_id,source_id) REFERENCES connections(owner_id,id),
  ADD FOREIGN KEY (owner_id,automation_id) REFERENCES automations(owner_id,id) ON DELETE SET NULL (automation_id),
  ADD FOREIGN KEY (owner_id,execution_id) REFERENCES executions(owner_id,id) ON DELETE SET NULL (execution_id);
