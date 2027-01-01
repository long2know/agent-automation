import type { Approval, Automation, Execution } from "./automation.js";
import type { Connection, Fields, User } from "./domain.js";

export interface ApiError {
  error: { code: string; message: string; requestId: string };
}
export interface Session {
  user: User;
  copilotEnabled: boolean;
  stravaEnabled: boolean;
  stravaWebEnabled: boolean;
  stravaWebTestTimeoutSeconds: number;
  logoutUrl?: string;
  canViewAzureCredit?: boolean;
  azureDefault?: import("./domain.js").ModelRef;
}
export interface Audit {
  id: string;
  actor: string;
  action: string;
  resourceId: string | null;
  createdAt: string;
  details: Fields;
}
export interface WorkerStatus {
  id: string;
  lastSeen: string;
  healthy: boolean;
}
export interface Dashboard {
  version: string;
  active: number;
  running: number;
  succeeded: number;
  failed: number;
  pending: number;
  attention: number;
  synchronized: number;
  tokens: number | null;
  cost: number | null;
  recent: Execution[];
  upcoming: Automation[];
  connections: Connection[];
  workers: WorkerStatus[];
  history: { day: string; succeeded: number; failed: number }[];
  usage: { model: string; tokens: number | null; cost: number | null; calls: number }[];
}
export interface ChatResponse {
  executionId: string;
  conversationId: string;
}
export interface SearchHit {
  id: string;
  label: string;
  area: "agents" | "automations" | "chat" | "connections" | "skills" | "history";
}
export interface ChatActivity {
  execution: Execution;
  approvals: Approval[];
}
