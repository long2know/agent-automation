# Connectors and tools

A connector is server code or an MCP service. A connection identifies an authorized
account; a tool identifies an operation. Instructions in a skill, remote description
or tool result never grant access. The API and worker use the same registry.

## Use a tool

- `GET /api/connectors` returns manifests, including required authentication,
  configuration schemas, capabilities and native operations.
- `GET /api/tools` returns available operations, bound to accessible connection IDs
  where required. Disconnected and disconnecting accounts are excluded. A failed MCP
  discovery does not hide the local catalog; test that connection for the error.
- `POST /api/tools/run` accepts `{name, connectionId?, input, dryRun?}`. It validates
  the request and queues a **202** execution. For example:

  ```json
  {"name":"example.echo","input":{"text":"Hello"},"dryRun":true}
  ```

  Inspect `/api/executions/:id` for the `tool:<key>:<name>` record and
  `/api/executions/:id/events` for progress. Direct runs use step ID `tool`.
  Dry runs validate access and inputs. Reads and explicitly previewable native tools
  execute; other writes return `{dryRun:true,tool,effect}` without requesting approval
  or dispatching. MCP discovery can still contact the server, but cannot call a tool.

| Native operation | Input and behavior |
| --- | --- |
| `automations.list` | Optional `q`, `limit` (1–100, default 20), `offset`. Returns `{items,total}`. |
| `automations.getStatus` | `automationId`. Returns schedule and last-run status for an owned automation. |
| `automations.run` | `automationId`. Requires approval, rejects circular ancestry and queues an enabled child. Returns `executionId`. |
| `history.list` | Same paging plus optional `automationId`, `status` and ISO `since` (creation time). Returns owner-scoped run summaries, not prompts or results. |
| `notifications.send` | `message`. Queues a notification for the execution owner. |
| `notifications.sendWebhook` | `message` and a **bound webhook connection**. No destination URL in tool input. Queued does not mean delivered. |
| `search.brave`, `search.searxng`, `search.azure` | One public `query` (1–300 characters). These are communication operations, not local reads. Azure requires a bound Responses connection. See [web search](providers.md#web-search). |
| `example.echo` | `text` (up to 4,000 characters). Returns `{text}` unchanged. |

Provider tests use model discovery; disconnects use the provider adapter. Fitness
operations use the Strava and Endurain adapters. Webhook tests issue `HEAD`, not a
notification. A POST-only receiver may reject that check. Delivery uses the notification
outbox. Both webhook and MCP accept no authentication or an optional bearer token
submitted as write-only `credentials.token`.

## Permissions, approvals and recovery

A deterministic job grants the named operation and connection through its explicit tool
step. Set `approval: true` to require confirmation. Agents always pass an explicit list
of grants, including `[]` for none. A grant matches **one exact name and connection**;
omitting a connection is not a wildcard. Missing, duplicate, `deny` and incompatible
`read` grants cannot execute. `ask` requires approval, `allow` permits that operation,
and optional `constraints` require exact values for each named top-level argument.
For example, `{"name":"history.list","mode":"read","constraints":{"status":"failed"}}`
permits only calls supplying `status: "failed"`. Agent `fitness.syncActivities` grants
must pin `destinationId` in constraints. Strava OAuth operations and tools marked
`agentAllowed: false` are not available to agents.

Administrative and delete actions always require approval. The approval binds the run,
stable invocation key, operation, effect, arguments and access revision; MCP also
binds the advertised contract. The worker checks permissions again on resume.
Ordinary token refreshes do not invalidate approvals. Connection edits and new
authorizations do. Webhook delivery also checks the revision saved when queued;
changing the destination cannot redirect a previously approved message.
Successful and partial results can be reused only for the same invocation. A nonzero
failure count on a real run records `partial`: downstream steps can inspect the output,
but the run fails. An interrupted write without durable recovery is not replayed.
For `needs_reconciliation`, verify the destination before starting another run.

## Remote MCP

1. Provide the HTTPS Streamable HTTP endpoint in a connection of kind `mcp`.
   If the operator sets `ALLOWED_ORIGINS`, it must include the exact origin. No embedded credentials,
   query, fragment, redirects, local subprocesses or user-supplied startup commands.
   Endpoint paths and bearer tokens are private; do not put them in labels or prompts.
2. Test via `POST /api/connections/:id/test`. The SDK opens a session and lists tools.
   `GET /api/connections/:id/tools` shows discovered definitions to the owner. Shared
   users see only enabled operations.
3. Save the reviewed names (for example `["mcp.report"]`) in `config.enabledTools`
   using the normal connection update. Missing or empty lists enable nothing. Bind
   the same name and connection ID in an agent grant or workflow step. Every MCP call
   needs human approval, regardless of server hints. Remote results are untrusted data.

Discovery is bounded to eight pages, 200 tools and a 2 MiB session budget. Names use
letters, digits, dots, underscores and hyphens (up to 116 characters before `mcp.`).
Untrusted JSON schemas are bounded to 16 KiB, 128 nodes and ten levels of nesting.
Use plain types, properties, required fields, arrays, bounds, enums, constants and
small `anyOf`/`allOf`/`oneOf` sets. References, regexes, unknown extensions and
credential fields are rejected. Declared output schemas require matching structured
results. Without one, the result is `{content: string[], structuredContent?}`.

For a local MCP service, have an administrator deploy it separately with a restricted
identity, no Docker socket or host mounts, resource limits and a private HTTPS proxy.
Trust its certificate in the API and worker, allow only its dedicated origin, then
add the Streamable HTTP connection above. The application never starts local commands.

## Native connector development

Use the `ITools` contract in `AgentAutomation.Service/Contracts.cs` and the
`example.echo` handler in `AgentAutomation.Service/Tools/Internal.cs` as a
minimal example:

1. Define strict input/output schemas and a manifest in `scripts/catalog.ts`. Choose a
   unique connector ID and qualified tool names outside the reserved `mcp.` namespace.
   Use `z.toJSONSchema(input, {io:"input"})` so defaulted inputs remain optional.
   Declare `connectionKind` when needed and the actual effect: `read`, `create`,
   `update`, `delete`, `communicate` or `admin`.
2. Implement the operation behind `NativeAsync`. Resolve secondary accounts with
   `app.Connections.GetAsync(ctx.OwnerId, id, kind, ctx.Ct)`. Parameterize and owner-scope
   database queries. Respect `ctx.Ct`; use approved endpoints and the shared
   network client. Return JSON data only, never credentials or raw remote errors.
   Implement `test` and, where supported, upstream `disconnect` for account connectors.
3. Declare `resumable: true` **only** for writes protected by persistent idempotency or
   checkpoints. Use `ctx.Id` and stable `ctx.Key`, not an attempt number. Set
   `supportsPreview: true` only when `ctx.DryRun` prevents all writes. Batch tools
   can declare `failureCountField` naming a numeric top-level output property.
   `notifyOnCompletion` opts direct live runs into the actionable notification policy.
   For interrupted batches, throw `ToolFailure` with a safe error and a validated partial
   output so completed items remain visible without altering retry classification.
4. Register the implementation via the service composition root. New credential
   types also need shared connection validation, storage rules and connection UI.
   No scheduler changes are necessary. Add synthetic tests for authorization, schema
   failures, cancellation, previews and recovery. Regenerate contracts with
   `npm run build:web`, then run `dotnet test AgentAutomation.Tests -c Release --filter FullyQualifiedName~Tools`.
