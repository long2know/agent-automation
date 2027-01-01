# AI provider connections

Add a separate connection for each credential set. The server resolves it for the execution owner,
not from browser or worker login state. Selecting a provider sends the prompt, selected history,
instructions, and any included context to that provider. Only grant access to data it may process.
Adapters do not choose a fallback; an explicitly configured agent fallback is a runtime decision.

## Ollama

To use a slower, self-hosted model for selected jobs, configure the existing
Ollama server in `.env`. No second model service is bundled or auto-started.

```dotenv
AGENT_AUTOMATION_OLLAMA_ENDPOINT=http://ollama:11434
AGENT_AUTOMATION_OLLAMA_MODEL=qwen3.5:latest
AGENT_AUTOMATION_OLLAMA_CONTEXT_LENGTH=8192
```

Use an origin reachable from the application container, without `/api`.
Only use HTTP on an isolated private network. Leave the endpoint empty to
disable Ollama. Administrators get the private read-only provider by default;
`AGENT_AUTOMATION_OLLAMA_USERS=authentik:example-uid` replaces that default
with a comma-separated list of approved identities, independent of Azure.

Install the exact tag on the server first. In **AI Providers**, test **Ollama**.
In **Automations → Run an AI agent → Model override**, select Ollama and
the installed model. This does not change the Azure default. You can also
select Ollama for an agent, a chat or your own default. Raise the agent and
job timeouts for slow inference; the Ollama provider deadline is ten minutes.

The adapter checks `/api/tags` and `/api/show` before sending a prompt. It
does not pull models, sends no Azure or Copilot credentials, rejects cloud
models, and streams `/api/chat` with the configured `num_ctx`, bounded
`num_predict` and thinking disabled. Tool calling requires model support
and agent grants. For local-only work do not grant external search or other
network tools, and do not configure a remote fallback.

## Azure OpenAI

### Operator configuration

Use these optional `.env` settings with either Compose file:

```dotenv
AGENT_AUTOMATION_AZURE_OPENAI_ENDPOINT=https://resource.openai.azure.com
AGENT_AUTOMATION_AZURE_OPENAI_API_KEY=
AGENT_AUTOMATION_AZURE_OPENAI_DEPLOYMENT=team-chat,small
AGENT_AUTOMATION_AZURE_OPENAI_DEFAULT_MODELS=chat:team-chat,memory:small
AGENT_AUTOMATION_AZURE_OPENAI_API_MODE=responses
AGENT_AUTOMATION_AZURE_OPENAI_API_VERSION=
AGENT_AUTOMATION_AZURE_USERS=authentik:example-uid
```

Supply the key privately. `AGENT_AUTOMATION_AZURE_RESOURCE_NAME` can replace
the endpoint for a standard `https://<resource>.openai.azure.com` resource.
Use only `AGENT_AUTOMATION_AZURE_OPENAI_DEPLOYMENT` for one or more Azure
deployment names. No plural Compose setting is needed. Leave
`AGENT_AUTOMATION_AZURE_OPENAI_DEFAULT_MODELS` blank to use the first
deployment for both roles. Any override must name a listed deployment.
The memory model is
identified in the catalog; saved preferences are explicit, not automatically
sent to a second model. The service does not run Agent Buddy's background
memory extraction.

By default only members of the configured admin group get a managed provider.
An explicit comma-separated `AGENT_AUTOMATION_AZURE_USERS` list **replaces**
that default. Use stable `authentik:<uid>` identifiers, not names or emails.
At sign-in, each eligible user gets a private read-only connection. API keys
are not copied to user records. Job, agent, personal and authorized system
models take precedence over the managed chat default. A managed provider is
not a fallback for an unavailable selected model. Remove access or change
settings in the environment and recreate the service. Sign in again to refresh
the catalog; workers recheck access before using the key.

### Personal or shared connections

1. Use the HTTPS resource **origin** (for example `https://resource.openai.azure.com`) as the
   connection endpoint. If `ALLOWED_ORIGINS` is configured, include that origin on both API and worker.
2. Select `key` and supply `credentials.apiKey`, or `entra` and supply **all three** of
   `credentials.tenantId`, `credentials.clientId` (both GUIDs), and `credentials.clientSecret`.
   Grant the service principal the required Azure OpenAI data-plane role. The adapter uses
   `ClientSecretCredential` with the Azure public cloud authority and
   `https://cognitiveservices.azure.com/.default`. No managed identity, CLI, browser, or
   default credential chain is used. Supply secrets through the write-only credentials fields,
   never the endpoint or the public configuration.
3. Enter each actual **deployment name** and its supported settings. Example public `config`:

   ```json
   {
     "endpoint": "https://resource.openai.azure.com",
     "auth": "entra",
     "apiVersion": "v1",
     "deployments": [
       { "id": "team-chat", "tools": true, "structured": true, "reasoning": ["low", "high"], "maxTokens": 4096 }
     ]
   }
   ```

4. Test the connection, then select a deployment. Validation calls the authenticated
   [models endpoint](https://learn.microsoft.com/en-us/rest/api/microsoft-foundry/azureopenai/models)
   without sending a prompt. That endpoint lists **models, not deployment aliases**. The picker
   returns only configured deployments; a successful test does not guarantee that a particular
   deployment, schema, or reasoning setting works.

### API modes

`auto` (environment default) selects Responses for deployment names in the
`gpt-6` and `gpt-5.6` families and Chat Completions otherwise. For custom aliases,
select the intended API explicitly. `responses` uses `/openai/v1/responses` with
streaming, `store: false`, local history and function results. `chat-completions`
uses streaming [Chat Completions](https://learn.microsoft.com/en-us/rest/api/microsoft-foundry/azureopenai/chat).
`chat-only` disables tools. Existing connections without an API mode keep
Chat Completions. The adapter does not switch protocols on failure.

`v1` is the default; `preview` and dated versions (`YYYY-MM-DD` or `YYYY-MM-DD-preview`) are
also accepted. Dated versions apply to Chat Completions, not Responses. Use a compatible deployment
and API version supporting `stream_options.include_usage` and `max_completion_tokens`.
Output is capped at the smaller of
the remaining request budget and the configured deployment maximum.

Tools use function schemas and stable wire names. The Azure adapter omits unsupported
validation keywords from function definitions sent to the model. The agent runtime
checks the original schema, grants and approvals before dispatch. Structured output
uses strict JSON Schema, not a prompt-only substitute. Use Azure's supported schema subset
(object root, required properties, `additionalProperties: false`); the runtime validates
the result locally. Set both `inputCostPerMillion` and `outputCostPerMillion` for a simple
cost estimate in your chosen currency. It uses reported input and output totals and does
not apply separate cache discounts. A disconnect removes the saved credential; rotate or
revoke the underlying key or service principal in Azure.

### Azure credit estimate

To enable the estimate, set `AGENT_AUTOMATION_AZURE_CREDIT_VIEWER` to a single
`authentik:<uid>` and supply the four billing settings below with the same
`AGENT_AUTOMATION_AZURE_CREDIT_` prefix. `MONTHLY_USD` is the monthly
allowance (Compose default `150`); it does not enable billing access by itself.
`SUBSCRIPTION_ID`, `TENANT_ID`, `CLIENT_ID` and `CLIENT_SECRET`
belong to a separate Entra service principal with **Cost Management Reader**
on that subscription. Do not use the OpenAI key. Only the viewer sees the
credit ring or can call `/api/azure/credit`, including when a result is cached.
The estimate subtracts subscription-wide billing-month-to-date pre-tax USD costs
from the allowance. Data can lag; successful estimates are cached for an hour.
If Cost Management throttles requests, the indicator shows when to retry in UTC.
The service waits at least five minutes or the longest retry delay Azure reports,
whichever is longer. This limit is independent of model usage.
Missing or non-USD data is reported as unavailable, not zero. This is not an
OpenAI-only cost, a live credit balance or a spending limit.

### Web search

In **Agents → Tool permissions**, grant one or more search operations. Prefer
**Ask before execution** to review the exact query. In **Chat**, turn on **Web
search** and choose a granted provider. New and reopened chats start with
search off. An agent step can restrict search to
one provider or turn it off. With no override, granted providers are considered
in order: Brave, SearXNG, Azure Web IQ. Only one is selected; failure or quota
exhaustion does not authorize a switch. The agent can decide not to search.

If a chat fails, **View execution** shows whether the search tool ran.
An Azure tool-definition rejection occurs before the search request. A Brave
or SearXNG rejection identifies the search service and its HTTP status.

- `search.brave`: set `AGENT_AUTOMATION_BRAVE_API_KEY`. The shared
  `AGENT_AUTOMATION_BRAVE_MONTHLY_LIMIT` defaults to 1,000 attempts per UTC
  month. Failed requests count and the counter survives restarts.
- `search.searxng`: set `AGENT_AUTOMATION_SEARCH_ENDPOINT` to an operator-trusted
  origin, e.g. `http://searxng:8080`, and enable the instance's JSON format.
- `search.azure`: bind the grant to the **same Azure connection** as the
  tool-enabled Responses deployment. For aliases set API mode `responses`.
  The separate hosted `web_search` request sends the short query, not the
  conversation. It can incur additional Azure Web IQ charges beyond model
  tokens. Confirm availability, billing and data-processing terms before use.

Use public queries only. Results are untrusted external data; inspect links
before acting on them. A prompt and its delegates share one search allowance.
Set `AGENT_AUTOMATION_SEARCH_ENABLED=false` to disable all search connectors.
The global search box still searches local application records.

## GitHub Copilot

1. Register an operator-owned **GitHub App** on GitHub.com with
   [Device Flow and expiring user tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app#using-the-device-flow-to-generate-a-user-access-token)
   enabled. Set `AGENT_AUTOMATION_COPILOT_CLIENT_ID` (the **client ID**, not the app ID)
   in `.env`. The optional `AGENT_AUTOMATION_COPILOT_CLIENT_SECRET` enables remote
   token revocation. For the split stack use `GITHUB_CLIENT_ID` and
   `GITHUB_CLIENT_SECRET_FILE` instead. Device authorization and
   [refresh](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)
   do not require an app secret. See [deployment](deployment.md) for secret mounts and key rotation.
2. Create a **private** Copilot connection. No PAT, installation token, copied profile or
   client-supplied credential is accepted. Start device authorization and enter the displayed
   code at `https://github.com/login/device` yourself. Check the app and account before accepting.
3. The API checks the resulting GitHub App user token against GitHub's user endpoint. This confirms
   **GitHub authorization**, not a Copilot entitlement. Test or retrieve models to check your
   account's catalog, then select an eligible model. Availability also depends on subscription,
   quota, SSO and organization policy.
4. On expiry or revocation, reconnect interactively. After disconnect, edit/save the connection
   to re-enable authorization. With a configured app secret the server requests
   [revocation of this token](https://docs.github.com/en/rest/apps/oauth-applications#delete-an-app-token),
   not every grant for the GitHub account. Without the secret, disconnect only clears local
   credentials. To revoke the entire authorization, including other tokens, use
   [GitHub settings → Applications](https://github.com/settings/apps/authorizations).

### What runs

The adapter uses `Microsoft.Copilot.SDK` 2.0.16 for .NET and its matching
platform runtime. Give the service user a private writable
`.copilot-runtime/` in the application working directory (Compose uses a memory-backed mount).
Each operation gets its own `empty`-mode stdio process and private home, a replacement environment
without inherited credentials, no ambient login and no runtime listener. Session journals are
memory-only. The process is stopped and its home removed after success, cancellation or failure.
The SDK controls provider traffic; restrict egress at the deployment boundary too.

Discovery excludes automatic routing, utility, disabled, ambiguous and incompatible entries.
Before a prompt, the adapter verifies managed settings, manual permission mode, the selected
model and requested reasoning effort, and a single-model allowlist. A session gets one model
turn, no autopilot continuation, no shell, file tools, Git, plugins, skills, hooks, SDK MCP
servers or subagents. Permission requests are rejected. Only visible assistant text, validated
proposals and selected usage fields leave the SDK; reasoning events are ignored.

### Tool proposals

Models advertising `toolCalls` can propose **one** explicitly offered operation per turn.
The SDK sees only named `custom:` functions with argument schemas. Their only handlers
record proposals, not operations. Each is a [terminal tool](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/context-management#terminal-tool-behavior):
success ends the SDK turn without feeding the recorder's acknowledgment back to the model.
`skipPermission` applies only to recording the proposal. It grants no permission to a connector.
Unexpected tool sources, extra calls, invalid arguments and conflicting IDs fail closed.

The application checkpoints the proposed action, checks budgets, binds its connection, enforces
grants and approvals, then executes through the same path as Azure. The next isolated session
imports matched assistant requests, invocations and actual results via `history.importConversation`.
An empty `sendMessages` batch continues the imported turn without inventing a user instruction
or re-executing the previous action. With no offered tools (including a final budgeted turn),
the session is text-only. A model without tool support cannot be used for a tool-enabled request.

The catalog does not guarantee native strict JSON Schema output; select Azure for those jobs.
The SDK receives an output-capability limit and over-budget reported output is rejected;
this is not a provider-side billing guarantee. Reported premium request multipliers and AI
credits remain distinct from monetary cost. Missing usage measurements stay unknown.

### Licensing and background use

The .NET SDK is MIT licensed. The bundled native runtime has a separate GitHub
Copilot CLI license, included in the image. Neither grants access to the hosted
service. GitHub documents [per-user GitHub App tokens](https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/github-oauth),
[multi-user isolation](https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/multi-tenancy)
and [background workers](https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/backend-services).
Each user needs their own eligible subscription. New prompts are attributed as automation, not
interactive human commands. Enable scheduled use only for authorized workloads permitted by
the user's plan, organization policies and [applicable terms](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features#github-copilot).
There is no blanket unattended-use entitlement, pooled account or organization installation-token
mode here. Use an authorized Azure service principal for service-owned automation.

## API and verification

The authenticated connection routes use the [shared HTTP contracts](architecture.md):

| Route | Behavior |
| --- | --- |
| `POST /api/connections/:id/device` | Owner only. Returns the human code, verification URI, poll interval (seconds) and UTC expiry. |
| `POST /api/connections/:id/poll` | Owner only. Returns `pending` with the next interval, or `authorized`. Respect the interval, including increases on `slow_down`. |
| `GET /api/connections/:id/models` | Returns `ModelInfo[]` for the authorized connection, not raw SDK or credential records. |
| `POST /api/connections/:id/test` | Checks access using the same discovery path. |
| `POST /api/connections/:id/disconnect` | Owner only. Disconnects the provider and clears stored secrets. |

Device state, access and refresh tokens use the owner- and connection-bound encrypted credential
store. Poll and refresh reservations use connection revisions so a late reply cannot restore a
disconnected grant. A lost single-use exchange can require fresh interactive authorization.

Run `dotnet test AgentAutomation.Tests -c Release` after `npm run build:web` for synthetic HTTP and SDK tests.
They do not contact providers, prove live entitlements, or validate a real deployment's capabilities.
