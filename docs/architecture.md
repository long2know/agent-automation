# Agent Automation

One .NET 11 application runs the ASP.NET Core API (serving a Vite build) and a
`BackgroundService` worker together by default. `--api-only` and `--worker` allow separate
PostgreSQL services. The database is the queue and source of truth. No request, browser session,
AI provider or in-memory timer owns a scheduled occurrence. `shared/` contains versioned
domain shapes, Zod validators and response types. At build time `scripts/export-contracts.ts`
exports these as JSON schemas and a tool catalog for the native C# validators.
`AgentAutomation.Service/Contracts.cs` defines the service boundaries, `App.cs`
composes them, and `Program.cs` hosts Kestrel. Pages live in `web/`. The npm
lockfile covers browser tooling and NuGet lockfiles cover the service and tests.
Backend tests use xUnit with disposable SQLite files or PostgreSQL schemas.
Playwright drives the ASP.NET test host. Use synthetic fixtures, never live grants.

## Reference decisions

The existing applications are design references rather than runtime dependencies.
Agent Buddy's `Http.cs` and nginx configuration informed the trusted identity and
streaming boundary. Its Copilot grants and model selection, and NomNomCam's provider
settings and refresh leases, informed the adapters. The implementation uses the
supported .NET SDK rather than inheriting a desktop login or a browser session.
Scout and Copilot Desktop were reviewed through public product documentation, not
unpublished source. OpenClaw, n8n, the MCP SDK, Microsoft Agent Framework and OpenAI
Agents informed the tool, scheduling and checkpoint contracts.

The Windows `sync.js` and its tests inform the `state.json` importer and
recovery behavior. No desktop browser session or Windows credentials are
imported. The fitness connector follows the
[Endurain v0.22.3 job contract](https://github.com/endurain-project/endurain/blob/v0.22.3/docs/integrate/background-operations.md)
and the supplied specification, not a probe of the deployed service. Strava's
[official API](https://developers.strava.com/docs/reference/) does not provide
an original recording download. The opt-in website connection uses an isolated
Chromium context and the connection vault, verifies athlete identity and stages
originals through the same durable path as user-supplied exports. It is
restricted to deterministic execution. The optional OAuth
path requires operator authorization under the [Strava API policy](https://www.strava.com/legal/api_policy);
leave it disabled if your intended storage, processing or transfer is not permitted.

## Boundaries

- `/api` requires Authentik's stable UID from a configured proxy peer. Writes require the
  pinned origin or the HTTPS origin of the proxy-validated `Host` and `X-Agent-Automation: 1`
  (including multipart). Request origins are not shared across users or processes. No local login.
  Group membership controls administration. Every user-owned query binds the internal
  user UUID, including background work. Shared and system connections need explicit grants.
  Credentials are separate encrypted records, never serialized as public connection objects.
- Configuration comes from `AgentAutomation.Service/Configuration.cs`. Configurable services require
  HTTPS. An optional operator origin list restricts both connection setup and execution.
  Don't follow redirects or accept user-supplied executable commands. Use `AppError`
  for safe public errors. Use structured log fields for identifiers, never bodies or headers.
- Migrations are checksummed and transactional. PostgreSQL uses `migrations/`,
  an advisory lock, JSONB, `timestamptz` and row locking. SQLite uses
  `migrations/sqlite/`, `BEGIN IMMEDIATE`, JSON text, ISO UTC timestamps and WAL.
  `AgentAutomation.Service/Database.cs` serializes SQLite access through one connection, including awaited
  transactions. Use the provided transaction client inside a transaction, not
  another pool checkout. Both stores use UUID keys, `owner_id`, snake_case columns,
  parameterized queries and durable uniqueness constraints.
- A run has an immutable automation snapshot and a leased execution identity. Manual,
  chat, webhook and scheduled work use the same queue. Steps use stable identifiers;
  `{{stepId.path}}` references prior outputs, not code. A condition step stops on false.
  A `when` guard skips just its step. Record consequential intent before dispatch and
  reconcile uncertain side effects instead of replaying them.
- Tools use one authorization path across native connectors and MCP. The explicit tool
  step is the job grant. For an agent pass the configured grants (including an empty list)
  and bind names to connections server-side. Approval covers the exact action, arguments,
  connection and run only. Skill text does not grant permission. Models never see credentials.
  Only observable text deltas, actions, usage and results belong in an execution timeline.
- Agent Automation adapts the compact sidebar, model picker and tabbed configuration of
  agent-buddy, nomnomcam's responsive cards and persisted appearance, and Fluent surfaces
  used in mahjong-copilot-cli. Use the shared Fluent v9 shell, tokens, fields, grids and
  error/loading/empty states. Pages are lazy, share one QueryClient and do not issue raw
  HTTP requests outside the typed client. Route names below are also the navigation paths.

## HTTP contracts

Paths below are relative to `/api` under the configured mount. Read models are exported by `shared/index.ts`.
Lists return `Page<T>` with `q`, `offset`, `limit` (default 50, maximum 200) unless
marked as arrays. CRUD means list, GET by id, POST input, PUT full input, DELETE by id.
Updates return the resource, DELETE returns 204. Errors use `ApiError` with a request ID.
Agent and skill updates require `If-Match: "1"` (substitute the version read when
opening the editor); missing and stale preconditions return 428 and 412 respectively.
Chat follow-ups preserve explicit model selections when omitted. Send `model: null`
and `reasoning: null` to return to inherited routing.
Run actions return `Execution` with status 202. All routes are owner-scoped except
explicit grants and admin routes.

| Route | Contract |
| --- | --- |
| `GET /session`, `PUT /settings` | `Session`; submit `Settings` and receive `User` |
| `GET /azure/credit` | Subscription-wide monthly USD `AzureCredit` estimate, configured viewer only |
| `GET /dashboard`, `GET /search?q=` | `Dashboard`, `SearchHit[]` |
| `GET /admin/users`, `PUT /admin/users/:id` | `Page<ManagedUser>`, `{enabled}` to `ManagedUser` (no private settings) |
| `GET/PUT /admin/settings`, `GET /admin/audit` | `Platform`, `Page<Audit>` |
| `/connections` | CRUD `ConnectionInput` to `Connection`; `?kind=` filters; credentials write-only |
| `POST /connections/:id/test`, `POST /connections/:id/disconnect` | `Connection` |
| `GET /connections/:id/models`, `POST /connections/:id/device`, `POST /connections/:id/poll` | `ModelInfo[]`, `DeviceCode`, `DeviceStatus` |
| `GET /connectors`, `GET /tools`, `GET /connections/:id/tools` | `Manifest[]`, enabled `ToolDefinition[]` (`?scope=native` skips remote MCP discovery), discovered MCP `ToolDefinition[]` |
| `/agents`, `/skills`, `/memory` | CRUD `AgentInput`, `SkillInput`, `MemoryInput` to `Agent`, `Skill`, `Memory` |
| `GET /agents/:id/versions`, `GET /skills/:id/versions` | `Page<Agent>`, `Page<Skill>` |
| `POST /chat` | `{agentId,prompt,conversationId?,model?,reasoning?,webSearch?}` to `ChatResponse`; `webSearch` restricts grants to `off`, `brave`, `searxng` or `azure` |
| `GET /conversations`, `DELETE /conversations/:id`, `GET /conversations/:id/messages` | `Page<Conversation>`, 204, `Page<Message>` |
| `/automations` | CRUD `AutomationInput` to `Automation`; list accepts `?scope=workflows` |
| `POST /schedules/preview` | `Trigger` to `SchedulePreview` |
| `POST /automations/:id/pause` | `Automation`; works even when a connected service is no longer available |
| `POST /automations/:id/run`, `POST /automations/:id/webhook` | `{dryRun?:boolean}`, authenticated webhook, both to `Execution` |
| `POST /tools/run` | `{name,connectionId?,input,dryRun?}` to `Execution` |
| `GET /executions`, `GET /executions/:id`, `POST /executions/:id/cancel` | `Page<Execution>` filters `automationId`, `status`, `conversationId`; `ExecutionDetail`; 204 |
| `GET /executions/:id/events`, `GET /executions/:id/stream` | `ExecutionEvent[]` after `?after=`; SSE `message` JSON events, `end` on terminal status. `delta` message = streamed text |
| `GET /approvals`, `POST /approvals/:id` | `Page<Approval>` filters `status`, `executionId`; `{approve:boolean}` to `Approval` |
| `GET /notifications`, `POST /notifications/:id/read` | `Page<Notification>`, 204 |
| `POST /connections/:id/authorize` | Strava OAuth `{url}` |
| `POST /fitness/files` | multipart fields `sourceId`, `activity` (JSON `Activity`), `file` last; returns `Activity` |
| `POST /fitness/migrate` | multipart `sourceId`, `destinationId`, `dryRun` string, `file` last; `MigrationResult` |
| `GET /fitness/records`, `POST /fitness/records/:id/reconcile` | `Page<SyncRecord>`; `{activityId}` to `SyncRecord` |

Fitness steps use `fitness.previewSync` and `fitness.syncActivities`, the source connection
and `SyncInput` (including `destinationId`); output `SyncResult`. Tool invocations use
the same execution detail screen as scheduled runs. Providers use connection kinds
`azure`, `ollama` and `copilot`; OAuth tokens and device state are not client configuration.
The `webhook` kind uses an HTTPS endpoint and optional bearer token. No provider
or destination is inferred from display names.
