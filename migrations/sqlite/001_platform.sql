-- UTC timestamps are ISO 8601 with milliseconds. JSON_TEXT has TEXT affinity,
-- including for scalar JSON values saved as workflow outputs and checkpoints.
CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  uid TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  admin BOOLEAN NOT NULL DEFAULT false,
  enabled BOOLEAN NOT NULL DEFAULT true,
  settings JSON_TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(settings)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT (now())
);
CREATE TABLE platform (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  settings JSON_TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(settings))
);
INSERT INTO platform (id) VALUES (1);
CREATE TABLE audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL REFERENCES users,
  action TEXT NOT NULL,
  resource_id TEXT,
  details JSON_TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now())
);
CREATE INDEX audit_actor ON audit_events (owner_id,created_at DESC);
CREATE TABLE connections (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  owner_id TEXT NOT NULL REFERENCES users,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','shared','system')),
  config JSON_TEXT NOT NULL CHECK (json_valid(config)),
  status TEXT NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified','connected','authorization','error','disconnecting','disconnected')),
  last_success TIMESTAMPTZ,
  revision INTEGER NOT NULL DEFAULT 1,
  access_revision INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  deleted_at TIMESTAMPTZ,
  managed BOOLEAN NOT NULL DEFAULT false CHECK (NOT managed OR (kind='azure' AND visibility='private')),
  UNIQUE (owner_id,id),
  CHECK (deleted_at IS NULL OR (status='disconnected' AND config='{}'))
);
CREATE UNIQUE INDEX managed_provider ON connections(owner_id) WHERE managed;
CREATE TABLE credentials (
  connection_id TEXT PRIMARY KEY NOT NULL REFERENCES connections ON DELETE CASCADE,
  ciphertext TEXT NOT NULL
);
CREATE TABLE access_grants (
  connection_id TEXT NOT NULL REFERENCES connections ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users,
  PRIMARY KEY (connection_id,user_id)
);
CREATE INDEX grants_user ON access_grants (user_id);
CREATE TABLE agents (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  owner_id TEXT NOT NULL REFERENCES users,
  config JSON_TEXT NOT NULL CHECK (json_valid(config)),
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  UNIQUE (owner_id,id)
);
CREATE TABLE skills (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  owner_id TEXT NOT NULL REFERENCES users,
  config JSON_TEXT NOT NULL CHECK (json_valid(config)),
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  UNIQUE (owner_id,id)
);
CREATE TABLE agent_versions (
  owner_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  config JSON_TEXT NOT NULL CHECK (json_valid(config)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  PRIMARY KEY (agent_id,version),
  FOREIGN KEY (owner_id,agent_id) REFERENCES agents(owner_id,id) ON DELETE CASCADE
);
CREATE TABLE skill_versions (
  owner_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  config JSON_TEXT NOT NULL CHECK (json_valid(config)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  PRIMARY KEY (skill_id,version),
  FOREIGN KEY (owner_id,skill_id) REFERENCES skills(owner_id,id) ON DELETE CASCADE
);
CREATE TABLE agent_tools (
  agent_id TEXT NOT NULL REFERENCES agents ON DELETE CASCADE,
  name TEXT NOT NULL,
  connection_id TEXT REFERENCES connections,
  mode TEXT NOT NULL,
  constraints JSON_TEXT NOT NULL CHECK (json_valid(constraints))
);
CREATE UNIQUE INDEX tool_permission ON agent_tools(agent_id,name,ifnull(connection_id,''));
CREATE TABLE agent_skills (
  owner_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  PRIMARY KEY (agent_id,skill_id),
  FOREIGN KEY (owner_id,agent_id) REFERENCES agents(owner_id,id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id,skill_id) REFERENCES skills(owner_id,id)
);
CREATE TABLE automations (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  owner_id TEXT NOT NULL REFERENCES users,
  spec JSON_TEXT NOT NULL CHECK (json_valid(spec)),
  name TEXT GENERATED ALWAYS AS (spec->>'name') STORED NOT NULL,
  enabled BOOLEAN GENERATED ALWAYS AS (spec->>'enabled') STORED NOT NULL,
  after_id TEXT,
  next_run TIMESTAMPTZ,
  last_run TIMESTAMPTZ,
  last_status TEXT,
  last_duration_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  UNIQUE (owner_id,id),
  FOREIGN KEY (owner_id,after_id) REFERENCES automations(owner_id,id),
  CHECK (id <> after_id)
);
CREATE INDEX scheduled ON automations (next_run) WHERE enabled;
CREATE INDEX dependencies ON automations (after_id) WHERE enabled;
CREATE TABLE memory (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  owner_id TEXT NOT NULL REFERENCES users,
  agent_id TEXT,
  automation_id TEXT,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  FOREIGN KEY (owner_id,agent_id) REFERENCES agents(owner_id,id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id,automation_id) REFERENCES automations(owner_id,id) ON DELETE CASCADE
);
CREATE INDEX scoped_memory ON memory(owner_id,agent_id,automation_id);
CREATE TABLE conversations (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  owner_id TEXT NOT NULL REFERENCES users,
  agent_id TEXT NOT NULL,
  title TEXT NOT NULL,
  session_key TEXT,
  model JSON_TEXT CHECK (model IS NULL OR json_valid(model)),
  reasoning TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  UNIQUE(owner_id,id),
  UNIQUE(owner_id,agent_id,session_key),
  FOREIGN KEY (owner_id,agent_id) REFERENCES agents(owner_id,id) ON DELETE CASCADE
);
CREATE TABLE workers (
  id TEXT PRIMARY KEY NOT NULL,
  last_seen TIMESTAMPTZ NOT NULL DEFAULT (now())
);
CREATE TABLE executions (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  owner_id TEXT NOT NULL REFERENCES users,
  automation_id TEXT,
  conversation_id TEXT,
  spec JSON_TEXT NOT NULL CHECK (json_valid(spec)),
  name TEXT GENERATED ALWAYS AS (spec->>'name') STORED NOT NULL,
  source TEXT NOT NULL,
  ancestry JSON_TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(ancestry)),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','waiting','approval','succeeded','failed','cancelled')),
  dry_run BOOLEAN NOT NULL DEFAULT false,
  priority INTEGER NOT NULL DEFAULT 0,
  attempt INTEGER NOT NULL DEFAULT 0,
  available_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  lease_token TEXT,
  lease_until TIMESTAMPTZ,
  worker_id TEXT,
  cancel_requested BOOLEAN NOT NULL DEFAULT false,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  result JSON_TEXT CHECK (result IS NULL OR json_valid(result)),
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  UNIQUE(owner_id,id),
  FOREIGN KEY (owner_id,automation_id) REFERENCES automations(owner_id,id),
  FOREIGN KEY (owner_id,conversation_id) REFERENCES conversations(owner_id,id)
);
CREATE UNIQUE INDEX automation_active ON executions (automation_id)
  WHERE status IN ('queued','running','waiting','approval');
CREATE UNIQUE INDEX conversation_active ON executions (conversation_id)
  WHERE status IN ('queued','running','waiting','approval');
CREATE INDEX queue_due ON executions (priority DESC,available_at) WHERE status IN ('queued','waiting','approval');
CREATE INDEX running_leases ON executions (lease_until,owner_id) WHERE status = 'running';
CREATE INDEX history ON executions (owner_id,created_at DESC);
CREATE INDEX job_history ON executions (automation_id,created_at DESC);
CREATE INDEX conversation_history ON executions(conversation_id);
CREATE INDEX retention ON executions(finished_at);
CREATE TABLE messages (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  owner_id TEXT NOT NULL REFERENCES users,
  conversation_id TEXT NOT NULL,
  execution_id TEXT,
  step_key TEXT NOT NULL DEFAULT 'chat',
  role TEXT NOT NULL CHECK(role IN ('user','assistant')),
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT (clock_timestamp()),
  FOREIGN KEY (owner_id,conversation_id) REFERENCES conversations(owner_id,id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id,execution_id) REFERENCES executions(owner_id,id),
  UNIQUE(conversation_id,execution_id,step_key,role)
);
CREATE INDEX message_history ON messages (conversation_id,created_at);
CREATE INDEX message_execution ON messages (execution_id);
CREATE TABLE execution_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  execution_id TEXT NOT NULL REFERENCES executions ON DELETE CASCADE,
  type TEXT NOT NULL,
  message TEXT NOT NULL,
  data JSON_TEXT CHECK (data IS NULL OR json_valid(data)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT (clock_timestamp())
);
CREATE INDEX event_cursor ON execution_events (execution_id,id);
CREATE TABLE execution_steps (
  execution_id TEXT NOT NULL REFERENCES executions ON DELETE CASCADE,
  key TEXT NOT NULL,
  status TEXT NOT NULL,
  input JSON_TEXT CHECK (input IS NULL OR json_valid(input)),
  output JSON_TEXT CHECK (output IS NULL OR json_valid(output)),
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  duration_ms INTEGER,
  PRIMARY KEY (execution_id,key)
);
CREATE TABLE checkpoints (
  execution_id TEXT NOT NULL REFERENCES executions ON DELETE CASCADE,
  key TEXT NOT NULL,
  value JSON_TEXT NOT NULL CHECK (json_valid(value)),
  PRIMARY KEY (execution_id,key)
);
CREATE TABLE tool_invocations (
  execution_id TEXT NOT NULL REFERENCES executions ON DELETE CASCADE,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  connection_id TEXT REFERENCES connections ON DELETE SET NULL,
  input JSON_TEXT NOT NULL CHECK (json_valid(input)),
  output JSON_TEXT CHECK (output IS NULL OR json_valid(output)),
  status TEXT NOT NULL,
  effect TEXT,
  resumable BOOLEAN NOT NULL DEFAULT false,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  duration_ms INTEGER,
  PRIMARY KEY(execution_id,key)
);
CREATE TABLE approvals (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  owner_id TEXT NOT NULL REFERENCES users,
  execution_id TEXT NOT NULL,
  key TEXT NOT NULL,
  action TEXT NOT NULL,
  details JSON_TEXT NOT NULL CHECK (json_valid(details)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  FOREIGN KEY (owner_id,execution_id) REFERENCES executions(owner_id,id) ON DELETE CASCADE,
  UNIQUE (execution_id,key)
);
CREATE INDEX pending ON approvals (owner_id,status,expires_at);
CREATE TABLE usage_records (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  owner_id TEXT NOT NULL REFERENCES users,
  execution_id TEXT NOT NULL,
  key TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cached_tokens INTEGER,
  cost REAL,
  limits JSON_TEXT CHECK (limits IS NULL OR json_valid(limits)),
  tool_calls INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  FOREIGN KEY (owner_id,execution_id) REFERENCES executions(owner_id,id) ON DELETE CASCADE,
  UNIQUE(execution_id,key)
);
CREATE INDEX usage_history ON usage_records(owner_id,created_at);
CREATE TABLE notifications (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  owner_id TEXT NOT NULL REFERENCES users,
  execution_id TEXT,
  channel_id TEXT REFERENCES connections,
  channel_revision INTEGER,
  message TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  read BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
  available_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  FOREIGN KEY (owner_id,execution_id) REFERENCES executions(owner_id,id),
  UNIQUE(owner_id,dedup_key)
);
CREATE INDEX delivery_due ON notifications(available_at) WHERE status='pending';
CREATE INDEX inbox ON notifications(owner_id,created_at DESC);
CREATE INDEX notification_execution ON notifications(execution_id);
CREATE TABLE activity_files (
  owner_id TEXT NOT NULL REFERENCES users,
  source_id TEXT NOT NULL,
  strava_id TEXT NOT NULL,
  activity JSON_TEXT NOT NULL CHECK (json_valid(activity)),
  filename TEXT NOT NULL,
  bytes BLOB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  FOREIGN KEY (owner_id,source_id) REFERENCES connections(owner_id,id),
  PRIMARY KEY (owner_id,source_id,strava_id)
);
CREATE INDEX artifact_expiry ON activity_files(expires_at);
CREATE TABLE sync_records (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  owner_id TEXT NOT NULL REFERENCES users,
  source_id TEXT NOT NULL,
  destination_id TEXT NOT NULL REFERENCES connections,
  source_account TEXT NOT NULL,
  destination_account TEXT NOT NULL,
  strava_id TEXT NOT NULL,
  title TEXT NOT NULL,
  automation_id TEXT,
  execution_id TEXT,
  activity_id TEXT,
  job_id TEXT,
  job_route TEXT,
  idempotency_key TEXT UNIQUE NOT NULL,
  file_hash TEXT,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  activity JSON_TEXT CHECK (activity IS NULL OR json_valid(activity)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  completed_at TIMESTAMPTZ,
  FOREIGN KEY (owner_id,source_id) REFERENCES connections(owner_id,id),
  FOREIGN KEY (owner_id,automation_id) REFERENCES automations(owner_id,id),
  FOREIGN KEY (owner_id,execution_id) REFERENCES executions(owner_id,id),
  UNIQUE(owner_id,source_account,destination_account,strava_id)
);
CREATE INDEX sync_history ON sync_records(owner_id,updated_at DESC);
CREATE INDEX sync_resume ON sync_records(owner_id,source_id,destination_id,status);
CREATE INDEX sync_execution ON sync_records(execution_id);
CREATE INDEX sync_automation ON sync_records(automation_id);
CREATE UNIQUE INDEX sync_job_claim ON sync_records(owner_id,destination_account,lower(job_id))
  WHERE job_id IS NOT NULL AND status <> 'needs_reconciliation';
CREATE UNIQUE INDEX sync_activity_claim ON sync_records(owner_id,destination_account,lower(activity_id))
  WHERE activity_id IS NOT NULL AND status <> 'needs_reconciliation';
CREATE TABLE sync_cursors (
  owner_id TEXT NOT NULL REFERENCES users,
  automation_id TEXT,
  scope TEXT NOT NULL,
  watermark TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  FOREIGN KEY (owner_id,automation_id) REFERENCES automations(owner_id,id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX sync_scope ON sync_cursors(owner_id,ifnull(automation_id,''),scope);
CREATE TABLE completion_occurrences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL REFERENCES users,
  automation_id TEXT NOT NULL,
  after_id TEXT NOT NULL,
  source_execution_id TEXT NOT NULL,
  ancestry JSON_TEXT NOT NULL CHECK (json_valid(ancestry)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT (now()),
  FOREIGN KEY (owner_id,automation_id) REFERENCES automations(owner_id,id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id,after_id) REFERENCES automations(owner_id,id) ON DELETE CASCADE,
  UNIQUE(automation_id,source_execution_id)
);
CREATE INDEX completion_backlog ON completion_occurrences(automation_id,id);
CREATE TABLE search_usage (
  provider TEXT NOT NULL,
  period TEXT NOT NULL,
  attempts INTEGER NOT NULL CHECK (attempts >= 0),
  PRIMARY KEY (provider,period)
);

-- SQLite cannot SET NULL on just the referenced ID in a composite foreign key.
-- Keep the owner and historical records intact when the parent expires.
CREATE TRIGGER detach_automation BEFORE DELETE ON automations BEGIN
  UPDATE executions SET automation_id=NULL WHERE automation_id=OLD.id;
  UPDATE sync_records SET automation_id=NULL WHERE automation_id=OLD.id;
END;
CREATE TRIGGER detach_conversation BEFORE DELETE ON conversations BEGIN
  UPDATE executions SET conversation_id=NULL WHERE conversation_id=OLD.id;
END;
CREATE TRIGGER detach_execution BEFORE DELETE ON executions BEGIN
  UPDATE messages SET execution_id=NULL WHERE execution_id=OLD.id;
  UPDATE notifications SET execution_id=NULL WHERE execution_id=OLD.id;
  UPDATE sync_records SET execution_id=NULL WHERE execution_id=OLD.id;
END;
