import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { QueryResultRow } from "pg";
import type {
  AgentStep,
  AutomationInput,
  Connection,
  ConnectionConfig,
  ConnectionKind,
  Credentials,
  Execution,
  Fields,
  Manifest,
  ModelInfo,
  Origin,
  Reasoning,
  ToolDefinition,
  ToolGrant,
  Usage,
  User,
} from "../shared/index.js";

declare module "fastify" {
  interface FastifyRequest {
    user: User;
    publicOrigin: string;
  }
}
export interface Config {
  port: number;
  host: string;
  publicOrigin?: string;
  databaseUrl: string;
  keys: Buffer[];
  trustedProxies: string[];
  adminGroup: string;
  allowedOrigins: string[];
  githubClientId?: string;
  githubClientSecret?: string;
  stravaClientId?: string;
  stravaClientSecret?: string;
  allowStravaApi: boolean;
  workerConcurrency: number;
  uploadBytes: number;
  logLevel: string;
  basePath?: string;
  logoutUrl?: string;
  proxySecret?: string;
  requireProxySecret?: boolean;
  azure?: {
    config: ConnectionConfig & { endpoint: string; defaultModel: string; memoryModel: string };
    apiKey: string;
    users: string[];
  };
  azureCredit?: {
    viewer: string;
    monthlyUsd: number;
    subscriptionId: string;
    tenantId: string;
    clientId: string;
    clientSecret: string;
  };
  search?: {
    enabled: boolean;
    braveApiKey?: string;
    braveMonthlyLimit: number;
    endpoint?: string;
  };
}
export interface Queryable {
  /** The native pg pool and its clients have no dialect property. */
  readonly dialect?: "sqlite" | "postgres";
  query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
}
export interface DbClient extends Queryable {
  release(): void;
  execScript?(script: string): void;
}
export interface Database extends Queryable {
  connect(): Promise<DbClient>;
  end(): Promise<void>;
  on?(event: "error", listener: (error: Error) => void): unknown;
}
export type Db = Database | DbClient;
export type Register = (api: FastifyInstance, app: App) => void;
export interface Vault {
  seal(context: string, value: Credentials): string;
  open(context: string, ciphertext: string): Credentials;
}
export interface ResolvedConnection extends Connection {
  credentials: Credentials;
  revision: number;
  accessRevision: number;
}
export interface Connections {
  list(ownerId: string, kind?: ConnectionKind): Promise<Connection[]>;
  get(ownerId: string, id: string, kind?: ConnectionKind): Promise<ResolvedConnection>;
  // Compare-and-swap: a late refresh must not resurrect a disconnected account.
  update(connection: ResolvedConnection, credentials: Credentials, config?: ConnectionConfig): Promise<void>;
  status(connection: ResolvedConnection, status: Connection["status"]): Promise<void>;
}
export interface Run extends Execution {
  spec: AutomationInput;
  leaseToken: string;
  ancestry: string[];
}
export interface RunContext {
  app: App;
  run: Run;
  signal: AbortSignal;
  key: string;
  activeModel?: import("../shared/index.js").ModelRef;
  modelBudget?: {
    tokens: number;
    charge(usage: Usage): Promise<void>;
  };
  event(type: string, message: string, data?: unknown): Promise<void>;
  load(key: string): Promise<unknown>;
  save(key: string, value: unknown): Promise<void>;
  approve(key: string, action: string, details: Fields): Promise<void>;
}
export interface Enqueue {
  ownerId: string;
  source: Origin;
  automationId?: string;
  spec?: AutomationInput;
  conversationId?: string;
  dryRun?: boolean;
  ancestry?: string[];
}
export interface Scheduler {
  enqueue(app: App, request: Enqueue, client?: DbClient): Promise<Execution>;
  tick(app: App): Promise<void>;
  runNext(app: App, workerId: string, signal: AbortSignal): Promise<boolean>;
  cancel(app: App, ownerId: string, executionId: string): Promise<void>;
}
export interface ToolCall {
  name: string;
  connectionId?: string;
  input: Fields;
  approval?: boolean;
}
export interface NativeConnector {
  manifest: Manifest;
  supportedModels?(connection: Connection): string[];
  execute(ctx: RunContext, call: ToolCall, connection?: ResolvedConnection): Promise<unknown>;
  test?(app: App, connection: ResolvedConnection, signal: AbortSignal): Promise<void>;
  disconnect?(app: App, connection: ResolvedConnection): Promise<void>;
}
export interface Tools {
  manifests(app: App, ownerId: string): Promise<Manifest[]>;
  discover(app: App, ownerId: string, grants?: ToolGrant[], scope?: "native"): Promise<ToolDefinition[]>;
  invoke(ctx: RunContext, call: ToolCall, grants?: ToolGrant[]): Promise<unknown>;
  test(app: App, connection: ResolvedConnection, signal: AbortSignal): Promise<void>;
  disconnect(app: App, connection: ResolvedConnection): Promise<void>;
}
export interface ModelCall {
  id: string;
  name: string;
  input: Fields;
}
export type ModelMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; calls?: ModelCall[] }
  | { role: "tool"; callId: string; content: string };
export interface ModelRequest {
  connection: ResolvedConnection;
  model: string;
  reasoning?: Reasoning;
  maxTokens: number;
  messages: ModelMessage[];
  tools: ToolDefinition[];
  /** Previously offered schemas for validating history only. Never register these for new calls. */
  historyTools?: ToolDefinition[];
  outputSchema?: Fields;
  signal: AbortSignal;
  delta(text: string): Promise<void>;
}
export interface ModelResponse {
  text: string;
  calls: ModelCall[];
  usage: Usage;
}
export interface Providers {
  models(app: App, connection: ResolvedConnection, signal: AbortSignal): Promise<ModelInfo[]>;
  generate(app: App, request: ModelRequest): Promise<ModelResponse>;
  disconnect(app: App, connection: ResolvedConnection): Promise<void>;
}
export interface Delivery {
  ownerId: string;
  executionId?: string;
  message: string;
  channelId?: string;
  channelRevision?: number;
  dedupKey: string;
  urgent?: boolean;
}
export interface Notifications {
  send(app: App, delivery: Delivery, db?: Db): Promise<void>;
  finished(app: App, execution: Execution, spec: AutomationInput, db?: Db): Promise<void>;
  deliver(app: App, signal: AbortSignal): Promise<void>;
}
export interface App {
  db: Database;
  config: Config;
  log: FastifyBaseLogger;
  vault: Vault;
  connections: Connections;
  providers: Providers;
  tools: Tools;
  native: NativeConnector[];
  scheduler: Scheduler;
  notifications: Notifications;
  executeWorkflow(ctx: RunContext): Promise<unknown>;
  runAgent(ctx: RunContext, step: AgentStep): Promise<unknown>;
}
