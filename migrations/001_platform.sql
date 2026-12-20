CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  uid text UNIQUE NOT NULL,
  name text NOT NULL,
  admin boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT true,
  settings jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE platform (
  id integer PRIMARY KEY CHECK (id = 1),
  settings jsonb NOT NULL DEFAULT '{}'
);
INSERT INTO platform (id) VALUES (1);
CREATE TABLE audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users,
  action text NOT NULL,
  resource_id uuid,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_actor ON audit_events (owner_id, created_at DESC);
CREATE TABLE connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users,
  name text NOT NULL,
  kind text NOT NULL,
  visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','shared','system')),
  config jsonb NOT NULL,
  status text NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified','connected','authorization','error','disconnected')),
  last_success timestamptz,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, id)
);
CREATE TABLE credentials (
  connection_id uuid PRIMARY KEY REFERENCES connections ON DELETE CASCADE,
  ciphertext text NOT NULL
);
CREATE TABLE access_grants (
  connection_id uuid NOT NULL REFERENCES connections ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users,
  PRIMARY KEY (connection_id,user_id)
);
CREATE INDEX grants_user ON access_grants (user_id);
CREATE TABLE agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users,
  config jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id,id)
);
CREATE TABLE skills (LIKE agents INCLUDING ALL);
ALTER TABLE skills ADD FOREIGN KEY (owner_id) REFERENCES users;
CREATE TABLE agent_versions (
  owner_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  version integer NOT NULL,
  config jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id,version),
  FOREIGN KEY (owner_id,agent_id) REFERENCES agents(owner_id,id) ON DELETE CASCADE
);
CREATE TABLE skill_versions (
  owner_id uuid NOT NULL,
  skill_id uuid NOT NULL,
  version integer NOT NULL,
  config jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (skill_id,version),
  FOREIGN KEY (owner_id,skill_id) REFERENCES skills(owner_id,id) ON DELETE CASCADE
);
CREATE TABLE agent_tools (
  agent_id uuid NOT NULL REFERENCES agents ON DELETE CASCADE,
  name text NOT NULL,
  connection_id uuid REFERENCES connections,
  mode text NOT NULL,
  constraints jsonb NOT NULL,
  UNIQUE NULLS NOT DISTINCT (agent_id, name, connection_id)
);
CREATE TABLE agent_skills (
  owner_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  skill_id uuid NOT NULL,
  PRIMARY KEY (agent_id,skill_id),
  FOREIGN KEY (owner_id,agent_id) REFERENCES agents(owner_id,id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id,skill_id) REFERENCES skills(owner_id,id)
);
CREATE TABLE automations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users,
  spec jsonb NOT NULL,
  name text GENERATED ALWAYS AS (spec->>'name') STORED NOT NULL,
  enabled boolean GENERATED ALWAYS AS ((spec->>'enabled')::boolean) STORED NOT NULL,
  after_id uuid,
  next_run timestamptz,
  last_run timestamptz,
  last_status text,
  last_duration_ms integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id,id),
  FOREIGN KEY (owner_id,after_id) REFERENCES automations(owner_id,id),
  CHECK (id <> after_id)
);
CREATE INDEX scheduled ON automations (next_run) WHERE enabled;
CREATE INDEX dependencies ON automations (after_id) WHERE enabled;
CREATE TABLE memory (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users,
  agent_id uuid,
  automation_id uuid,
  text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (owner_id,agent_id) REFERENCES agents(owner_id,id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id,automation_id) REFERENCES automations(owner_id,id) ON DELETE CASCADE
);
CREATE INDEX scoped_memory ON memory(owner_id,agent_id,automation_id);
CREATE TABLE conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users,
  agent_id uuid NOT NULL,
  title text NOT NULL,
  session_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(owner_id,id),
  UNIQUE(owner_id,agent_id,session_key),
  FOREIGN KEY (owner_id,agent_id) REFERENCES agents(owner_id,id) ON DELETE CASCADE
);
CREATE TABLE workers (
  id text PRIMARY KEY,
  last_seen timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE executions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users,
  automation_id uuid,
  conversation_id uuid,
  spec jsonb NOT NULL,
  name text GENERATED ALWAYS AS (spec->>'name') STORED NOT NULL,
  source text NOT NULL,
  ancestry uuid[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','waiting','approval','succeeded','failed','cancelled')),
  dry_run boolean NOT NULL DEFAULT false,
  priority integer NOT NULL DEFAULT 0,
  attempt integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  worker_id text,
  cancel_requested boolean NOT NULL DEFAULT false,
  elapsed_ms integer NOT NULL DEFAULT 0,
  result jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  UNIQUE(owner_id,id),
  FOREIGN KEY (owner_id,automation_id) REFERENCES automations(owner_id,id) ON DELETE SET NULL (automation_id),
  FOREIGN KEY (owner_id,conversation_id) REFERENCES conversations(owner_id,id) ON DELETE SET NULL (conversation_id)
);
CREATE UNIQUE INDEX automation_active ON executions (automation_id)
  WHERE status IN ('queued','running','waiting','approval');
CREATE UNIQUE INDEX conversation_active ON executions (conversation_id)
  WHERE status IN ('queued','running','waiting','approval');
CREATE INDEX queue_due ON executions (priority DESC,available_at) WHERE status IN ('queued','waiting','approval');
CREATE INDEX running_leases ON executions (lease_until,owner_id) WHERE status = 'running';
CREATE INDEX history ON executions (owner_id,created_at DESC);
CREATE INDEX job_history ON executions (automation_id,created_at DESC);
CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users,
  conversation_id uuid NOT NULL,
  execution_id uuid,
  role text NOT NULL CHECK(role IN ('user','assistant')),
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (owner_id,conversation_id) REFERENCES conversations(owner_id,id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id,execution_id) REFERENCES executions(owner_id,id) ON DELETE SET NULL (execution_id),
  UNIQUE(conversation_id,execution_id,role)
);
CREATE INDEX message_history ON messages (conversation_id,created_at);
CREATE TABLE execution_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  execution_id uuid NOT NULL REFERENCES executions ON DELETE CASCADE,
  type text NOT NULL,
  message text NOT NULL,
  data jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX event_cursor ON execution_events (execution_id,id);
CREATE TABLE execution_steps (
  execution_id uuid NOT NULL REFERENCES executions ON DELETE CASCADE,
  key text NOT NULL,
  status text NOT NULL,
  input jsonb,
  output jsonb,
  error text,
  started_at timestamptz NOT NULL DEFAULT now(),
  duration_ms integer,
  PRIMARY KEY (execution_id,key)
);
CREATE TABLE checkpoints (
  execution_id uuid NOT NULL REFERENCES executions ON DELETE CASCADE,
  key text NOT NULL,
  value jsonb NOT NULL,
  PRIMARY KEY (execution_id,key)
);
CREATE TABLE tool_invocations (
  execution_id uuid NOT NULL REFERENCES executions ON DELETE CASCADE,
  key text NOT NULL,
  name text NOT NULL,
  connection_id uuid REFERENCES connections ON DELETE SET NULL,
  input jsonb NOT NULL,
  output jsonb,
  status text NOT NULL,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  duration_ms integer,
  PRIMARY KEY(execution_id,key)
);
CREATE TABLE approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users,
  execution_id uuid NOT NULL,
  key text NOT NULL,
  action text NOT NULL,
  details jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (owner_id,execution_id) REFERENCES executions(owner_id,id) ON DELETE CASCADE,
  UNIQUE (execution_id,key)
);
CREATE INDEX pending ON approvals (owner_id,status,expires_at);
CREATE TABLE usage_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users,
  execution_id uuid NOT NULL,
  key text NOT NULL,
  provider_id uuid NOT NULL,
  model text NOT NULL,
  input_tokens integer,
  output_tokens integer,
  cached_tokens integer,
  cost numeric,
  limits jsonb,
  tool_calls integer NOT NULL,
  duration_ms integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (owner_id,execution_id) REFERENCES executions(owner_id,id) ON DELETE CASCADE,
  UNIQUE(execution_id,key)
);
CREATE INDEX usage_history ON usage_records(owner_id,created_at);
CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users,
  execution_id uuid,
  channel_id uuid REFERENCES connections,
  message text NOT NULL,
  dedup_key text NOT NULL,
  read boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (owner_id,execution_id) REFERENCES executions(owner_id,id) ON DELETE SET NULL (execution_id),
  UNIQUE(owner_id,dedup_key)
);
CREATE INDEX delivery_due ON notifications(available_at) WHERE status='pending';
CREATE INDEX inbox ON notifications(owner_id,created_at DESC);
CREATE TABLE activity_files (
  owner_id uuid NOT NULL REFERENCES users,
  source_id uuid NOT NULL REFERENCES connections,
  strava_id text NOT NULL,
  activity jsonb NOT NULL,
  filename text NOT NULL,
  bytes bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id,source_id,strava_id)
);
CREATE INDEX artifact_expiry ON activity_files(expires_at);
CREATE TABLE sync_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users,
  source_id uuid NOT NULL REFERENCES connections,
  destination_id uuid NOT NULL REFERENCES connections,
  source_account text NOT NULL,
  destination_account text NOT NULL,
  strava_id text NOT NULL,
  title text NOT NULL,
  automation_id uuid REFERENCES automations ON DELETE SET NULL,
  execution_id uuid REFERENCES executions ON DELETE SET NULL,
  activity_id text,
  job_id text,
  job_route text,
  idempotency_key text UNIQUE NOT NULL,
  file_hash text,
  status text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  error text,
  activity jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE(owner_id,source_account,destination_account,strava_id)
);
CREATE INDEX sync_history ON sync_records(owner_id,updated_at DESC);
CREATE INDEX sync_resume ON sync_records(owner_id,source_id,destination_id,status);
