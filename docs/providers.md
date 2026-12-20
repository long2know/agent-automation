# AI provider connections

Add a separate connection for each credential set. The server resolves it for the execution owner,
not from browser or worker login state. Selecting a provider sends the prompt, selected history,
instructions, and any included context to that provider. Only grant access to data it may process.
Neither adapter chooses a fallback; an explicitly configured agent fallback is a runtime decision.

## Azure OpenAI

1. Add the exact HTTPS resource **origin** (for example `https://resource.openai.azure.com`) to
   `ALLOWED_ORIGINS` for both API and worker. Use that origin as the connection endpoint.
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

The adapter uses streaming [Chat Completions](https://learn.microsoft.com/en-us/rest/api/microsoft-foundry/azureopenai/chat).
`v1` is the default; `preview` and dated versions (`YYYY-MM-DD` or `YYYY-MM-DD-preview`) are
also accepted. Dated versions use the deployment-specific route. Use a compatible deployment
and API version supporting `stream_options.include_usage` and `max_completion_tokens`.
Responses-only models are not supported by this adapter. Output is capped at the smaller of
the remaining request budget and the configured deployment maximum.

Tools use function schemas and stable wire names. Provider replies are proposals only;
the agent runtime checks arguments, grants and approvals before dispatch. Structured output
uses strict JSON Schema, not a prompt-only substitute. Use Azure's supported schema subset
(object root, required properties, `additionalProperties: false`); the runtime validates
the result locally. Set both `inputCostPerMillion` and `outputCostPerMillion` for a simple
cost estimate in your chosen currency. It uses reported input and output totals and does
not apply separate cache discounts. A disconnect removes the saved credential; rotate or
revoke the underlying key or service principal in Azure.

## GitHub Copilot

1. Register an operator-owned **GitHub App** on GitHub.com with
   [Device Flow and expiring user tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app#using-the-device-flow-to-generate-a-user-access-token)
   enabled. Configure `GITHUB_CLIENT_ID` (the **client ID**, not the app ID). The optional
   `GITHUB_CLIENT_SECRET_FILE` enables remote token revocation; device authorization and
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

The adapter uses the pinned `@microsoft/copilot-sdk` 2.0.16 and its matching platform runtime.
Keep optional platform packages installed and give the service user a private writable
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

The installed SDK and platform package declare MIT licenses. That does **not** license access
to the hosted service. GitHub documents [per-user GitHub App tokens](https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/github-oauth),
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

Run `node --import tsx --test 'server/providers/*.test.ts'` for synthetic HTTP and SDK tests.
They do not contact providers, prove live entitlements, or validate a real deployment's capabilities.
