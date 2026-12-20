import type { Automation, AutomationInput, Execution, ExecutionStatus, Origin } from "../../shared/index.js";

interface ResourceRow {
  id: string;
  owner_id: string;
  created_at: Date;
  updated_at: Date;
  spec: AutomationInput;
}

export interface AutomationRow extends ResourceRow {
  next_run: Date | null;
  last_run: Date | null;
  last_status: ExecutionStatus | null;
  last_duration_ms: number | null;
}

export interface ExecutionRow extends ResourceRow {
  automation_id: string | null;
  conversation_id: string | null;
  source: Origin;
  ancestry: string[];
  name: string;
  status: ExecutionStatus;
  dry_run: boolean;
  attempt: number;
  elapsed_ms: number;
  cancel_requested: boolean;
  lease_token: string | null;
  worker_id: string | null;
  lease_until: Date | null;
  started_at: Date | null;
  finished_at: Date | null;
  result: unknown;
  error: string | null;
}

function resource(row: ResourceRow) {
  return {
    id: row.id,
    ownerId: row.owner_id,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function toAutomation(row: AutomationRow): Automation {
  return {
    ...row.spec,
    ...resource(row),
    nextRun: row.spec.enabled ? (row.next_run?.toISOString() ?? null) : null,
    lastRun: row.last_run?.toISOString() ?? null,
    lastStatus: row.last_status,
    lastDurationMs: row.last_duration_ms,
  };
}

export function toExecution(row: ExecutionRow): Execution {
  return {
    ...resource(row),
    automationId: row.automation_id,
    conversationId: row.conversation_id,
    source: row.source,
    name: row.name,
    status: row.status,
    dryRun: row.dry_run,
    attempt: row.attempt,
    startedAt: row.started_at?.toISOString() ?? null,
    finishedAt: row.finished_at?.toISOString() ?? null,
    result: row.result,
    error: row.error,
  };
}
