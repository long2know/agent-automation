# Using Agent Automation

After [installation](../README.md#self-host-with-docker-compose), sign in through
Authentik. Your first request creates an account tied to your stable UID. In
**Settings**, choose your time zone, theme, quiet hours and token limit.
Use **Ctrl/Cmd+K** to find a page or resource.

**Connectors** lists integrations and their operations (tools). **Connections**
holds the accounts a tool can use. An **agent** combines instructions, a model
and explicit permissions. **Skills** provide reusable instructions, not access.
An **automation** defines when to run a job or a workflow of ordered steps.

For webhook and MCP connections, enter the full HTTPS URL. The path
is encrypted and hidden on edit; saving the displayed origin keeps it. Use a
new connection to change the endpoint. After disconnecting, re-enter the full
URL and any credentials to reconnect.

## First run without AI

In **Automations**, create a manual workflow. Add **Connector operation** then
**Send notification** using these step IDs and values. Leave the channel unset
for in-app delivery. The equivalent [API](architecture.md#http-contracts) body
for `POST /api/automations` is:

```json
{
  "name": "Worker check",
  "type": "workflow",
  "trigger": { "type": "manual" },
  "steps": [
    { "id": "echo", "kind": "tool", "tool": "example.echo", "input": { "text": "Worker ready" } },
    { "id": "report", "kind": "notify", "message": "{{echo.text}}" }
  ],
  "notification": { "policy": "never" }
}
```

Save and dry-run it. In **Execution History**, check the tool output and
skipped notification. Run it normally and look for *Worker ready* in
**Notifications** after any quiet hours. `never` suppresses completion alerts,
not explicit sends. A second Authentik user should see a separate history.

## Schedules and runs

- Set an IANA time zone per schedule. For cron, enter **minute hour day month
  weekday** and check the next five times around daylight saving changes.
  Other triggers include manual, one-time and successful completion of another
  job. Heartbeats and condition monitors use cron. For example, schedule a
  connection health check `*/30 * * * *` with policy `state` to alert on
  transitions after the first result.
- A webhook trigger accepts `POST /api/automations/:id/webhook` under the
  configured mount, not anonymous callbacks. Like other API writes it requires
  the authenticated owner, the public `Origin` (without the mount path) and
  `X-Agent-Automation: 1`. An outbound notification
  webhook is a separate [connection](connectors.md).
- For missed runs choose `skip`, `once` (combine into one) or `catchup`
  (run each in order). Only one execution per automation can be active,
  including waits for approval. Pausing allows manual runs and doesn't
  cancel a queued run. Pausing or changing a completion-triggered job clears
  its deferred occurrences so stale events cannot dispatch edited actions.
- Set priority, timeout and retry limit. Transient failures use bounded
  backoff. Retries reuse completed steps; **Run now** creates a new execution.
  Cancellation cannot undo a completed external operation.
- Dry runs retain separate history without changing the last operational result.
  They can perform reads, discovery and fitness previews. They skip agent,
  approval, notification, wait and health steps and don't dispatch tool writes.
  They aren't an end-to-end test; a skipped step has no output to reference.

## Nightly Strava → Endurain sync

### Connect the accounts

1. To automate original downloads without registering an API app, enable
   [Strava website sign-in](deployment.md#strava-sign-in-and-endurain). In
   **Fitness → Connect with Strava**, choose **Strava website (email and password)**,
   enter your credentials and select **Save and connect**. The connection is
   bound to the signed-in athlete. The worker reuses the encrypted session and
   signs in again when needed, even when your browser is closed. If Strava
   requires a one-time code or interactive challenge, the connection reports
   **Authorization required** instead of bypassing it.

   To work from manual files instead, choose **User-supplied exports**, enter
   a stable athlete ID and stage original recordings and metadata in Fitness.
   For optional API discovery, after [one-time server setup](deployment.md#strava-sign-in-and-endurain),
   select **Fitness → Connect with Strava** instead. Confirm the connection name,
   sign in on Strava in the same tab and allow activity access, including
   private activities. You return to the connection with your athlete ID
   filled in. The server exchanges the one-time code, encrypts the tokens
   and renews access when a job needs it, even with the browser closed.
   If Strava revokes access, choose **Reauthorize Strava** on that connection.
   OAuth provides metadata, **not original recordings**.
2. Select **Add Endurain** and enter the server's HTTPS origin and a stable
   destination account ID. **Open Endurain security settings** and create an
   [API key](https://docs.endurain.com/integrate/api-keys/) with `activities:read`,
   `activities:upload` and `activities:write`. Enter it once in the connection,
   not in a job or prompt. Endurain reserves password and SSO sign-in for its
   own apps. When the key expires, replace it on the same connection.
   Test both connections. Reuse the same account identifiers across jobs;
   connection UUIDs are not account IDs.
3. If you've synchronized before, **migrate before running any imports**.
   An empty local history does not mean the destination is empty.

### Migrate existing history

Stop the old schedule before cutover. Back up the original `state.json` and
database. In **Fitness**, choose the exact source and destination, then
**Import state.json** → **Preview migration**. Supply only UTF-8 JSON state
data, never browser profiles or credentials. Synthetic example:

```json
{
  "processedStravaIds": ["1001", "1001"],
  "pendingImports": {
    "1002": {
      "title": "Indoor training",
      "sport": "Run",
      "trainer": true,
      "description": null,
      "uploadKey": "strava-1002-550e8400-e29b-41d4-a716-446655440000",
      "jobId": "1ca0eb87-979e-4905-b31c-c142fc5908ee",
      "jobRoute": "/jobs/1ca0eb87-979e-4905-b31c-c142fc5908ee"
    },
    "1003": { "title": "Outcome unknown" }
  },
  "history": [{ "stravaId": "1001", "title": "Morning walk" }],
  "lastRun": "2026-01-02T07:00:00Z"
}
```

For an empty account pair expect **1 processed, 1 pending, 1 ambiguous,
1 duplicate**. The dry run writes no records. `history` can enrich processed
IDs; `lastRun` doesn't start a schedule. Review the counts, then choose
**Confirm import**. Verified records are preserved. Processed IDs supersede
local discoveries that never reached upload. Conflicting job or destination
claims are held for reconciliation, not automatically resumed. Processed
IDs become `migrated` and are skipped by default. A current job UUID can
resume polling; a pending activity UUID needs verification. Reconcile ambiguous
entries. Migration doesn't upload files or verify every historical match.

The Windows script's `uploadKey` is the original upload idempotency key.
An `uploadKey` alone cannot prove acceptance; reconcile it rather than
uploading again. The importer recognizes `jobRoute` relative to `/api/v1`
and checks it against `jobId`. If `endurainId` is also present, the job
must confirm that activity. A pending record's title, sport, trainer flag
and description can finish metadata editing without a second upload.
Records without a start time are not counted as new workouts.

### Stage, preview and schedule

1. With website sign-in, the worker downloads available originals during live
   sync. Otherwise, in **Fitness** → **Upload original**, stage one FIT, TCX or GPX at a time,
   optionally gzip-compressed. Enter the matching Strava ID, exact title, type
   and start time in the displayed time zone. Include trainer status, description
   and metrics when available. Both compressed and expanded files must fit
   `UPLOAD_BYTES` (default 16 MiB). Positionless TCX converts to FIT preserving
   available heart rate and laps without adding GPS. Other supported originals
   pass through after decompression. No ZIP import or reconstruction from streams.
2. Choose **Preview sync** (`fitness.previewSync`) on the Strava connection.
   Review each candidate. `ready` means staged, not accepted by Endurain.
   `download_on_sync` means the worker will attempt to fetch the original
   during a live run; the preview does not download it.
   `needs_file` means supply the recording. Example input for preview and
   sync (substitute your Endurain connection UUID):

   ```json
   {
     "destinationId": "d01c0fc2-7192-45e9-b409-550cb7993db9",
     "count": 20,
     "incremental": true,
     "overlapHours": 48,
     "updateExisting": false
   }
   ```

   Discovery defaults to the newest 20. An incremental run tracks its own
   automation, account pair and filter scope. Subsequent runs overlap the last
   completed cursor and process gaps oldest first. For backfill, disable
   incremental mode and preview small batches using
   `after` (inclusive) and `before` (exclusive), or `days`. Filter sports with
   `include` and `exclude`.
3. Try **Run sync** against a test destination first. This **writes data**:
   `fitness.syncActivities` evaluates the filters again, so matches may change.
   Inspect `syncedCount`, `skippedCount`, `errorCount` and individual statuses
   in history. A direct sync uses actionable in-app alerts. Check the activity
   and notes in Endurain.
4. In **Sync settings** or **Sync preview**, use **Schedule sync**. Verify the
   transferred accounts, filters and mappings. Set cron `0 23 * * *` in `America/Los_Angeles`
   (11 PM Pacific), missed runs `once`, and `actionable` in-app notifications
   for synchronized titles and Strava IDs or problems, not unchanged runs.
   Keep supplying originals.

Normal sync skips completed records and never propagates deletions.
`updateExisting` opts into metadata updates for linked records. The connector
uses the source title, appends the Strava link to **private notes** and adds
recognized race-results URLs under **Official results** in the description.
Review URLs, including query parameters, before sharing. Existing notes and
descriptions are preserved. Trainer runs map to `treadmill_run`; Walk, Hike,
Tennis and Pickleball map to lowercase types. Use `mappings` for overrides.
Keep your own originals: staging is temporary. `archiveDays` requests retention
after import, subject to the platform artifact limit.

### Recovery and reconciliation

Records are unique per owner, source account, destination server/account and
Strava ID. The worker saves the import key before upload and sends the same
quoted `Idempotency-Key` on retries. Each invocation freezes the ordered batch
before dispatch; a worker restart resumes the same selection. HTTP 202 is **acceptance**, not success.
The adapter expects a matching `/api/v1/jobs/{jobId}` result with one activity
UUID. It reads the activity, requires a strong ETag for changes, patches with
`If-Match` and verifies saved metadata before marking the record `completed`.

| Status or symptom | What to do |
| --- | --- |
| `awaiting_import` | Let the worker poll the saved job. If stopped, rerun the same sync to continue, not a new upload. |
| `pending_metadata` in preview, or an activity ID with failed metadata | Check permissions, field limits and ETag support. For corrected source values, restage the file with updated metadata and explicitly select `updateExisting`. This reuses the verified activity ID. |
| `upload_rejected` | Only after definite refusal: supply a corrected original for the same Strava ID. New file bytes start a new operation. An ambiguous response never allows replacement. |
| `needs_authorization` or `needs_metadata` | Reauthorize the original account or supply missing activity metadata, then preview again. |
| `needs_reconciliation`, `import_failed` or a lost upload response | Check the original job and activity in Endurain before taking further action. Don't reset history, change account IDs or create a fresh key to force a retry. |

For an inactive unresolved record, provide the **Endurain activity UUID** in
**Fitness** to reconcile. The server checks the native Strava identifier or
private source link, not the title or date. A verified link normally becomes
`imported`; rerun sync for metadata verification. A `migrated` record stays
`migrated`. Without a verified match, leave it unresolved and investigate.
Unfinished imports prevent deletion of their accounts. Disconnect to revoke
credentials, then reconnect the same account to continue recovery.
Legacy numeric IDs and old ingestion routes can't be polled as current jobs.

## Agent prompts and hybrid workflows

When you override a model in Chat, the conversation keeps that selection
across reloads. To change where the conversation history is sent, open model
options and explicitly choose a different provider or return to defaults.
Saving an agent or skill checks the version you originally opened. If someone
edited it in another tab, inspect the newer version before discarding your draft.

Configure an [AI provider](providers.md) and check **Models**. Selection is
step override → agent → user → authorized system default. Only configure a
fallback if it may receive the same data. Never put credentials in prompts,
memory, skill instructions or tool arguments.

For a slower local job, choose [Ollama](providers.md#ollama) in that step's
**Model override** and select the installed tag. This leaves chat and the
other jobs on their existing defaults.

**Weekly report:** in **Agents**, create *Fitness Assistant* with a tool-capable
Azure deployment and instructions “Use recorded totals only. Do not guess.”
Grant `read` on `fitness.getTrainingSummary` for your **export** source only.
In **Chat**, try “Compare the last seven days with the preceding seven using
my training summary. Report distance by sport, time and elevation; mark missing
totals unknown.” Inspect the tool call and usage. Schedule the same prompt in
an agent automation at `0 19 * * 0` (Sunday 7 PM), fresh session, `summary`
notification policy. Only use exports you are authorized to share with the model.
Workflows with agents or direct Azure Web IQ steps cannot use Strava OAuth
or direct Endurain tools.

**Review a summary before sending:** create a separate plain-text agent with
no tools, memory or output schema. In **Workflows**, use these steps in order
with completion policy `failure`:

| Step ID | Kind | Configuration |
| --- | --- | --- |
| `sync` | Tool | `fitness.syncActivities` with the export source and input above. For a safe rehearsal, substitute a transform with `{"syncedCount":2,"errorCount":0}`. |
| `errors` | Notify | Message `Check {{sync.errorCount}} sync errors` **when** `sync.errorCount` `gt` numeric `0`. |
| `new` | Condition | Continue if `sync.syncedCount` `gt` numeric `0`; otherwise stop before calling the model. |
| `draft` | Agent | Select the plain-text agent. Prompt: `Write a one-sentence confirmation that {{sync.syncedCount}} activities were synchronized.` |
| `send` | Tool | `notifications.send` with `{"message":"{{draft}}"}` and **require approval** enabled. |

A `when` guard skips one step; a false condition ends the workflow. References
use previous step IDs, not executable code. A partial sync exposes counts to
later steps but still fails the run. A thrown error stops the workflow.

Run the rehearsal normally. Inspect the proposed message in **Approvals**.
**Approve once** resumes the same execution; rejection or expiry prevents the
send. Neither undoes an earlier import or model call. To require consent for
model access too, insert **Request approval** before `draft`. Agent tool grants
in `ask` mode also request approval.

## Operator checks

- **401/403:** verify the proxy peer, stable UID, write origin, group membership
  and account status. Administrators manage users, concurrency, retention and
  audit history. Shared and system connections require explicit grants; Strava
  and Copilot authorizations are private.
- **Stalled execution:** check worker health and pending approvals. For delayed
  live updates disable SSE buffering at every proxy. Inspect the execution ID,
  steps and request ID instead of sharing prompts, files or credentials.
- **Missing message:** check quiet hours, completion policy and delivery status.
  A queued webhook isn't confirmed delivery. Configure an HTTPS
  receiver that deduplicates by `Idempotency-Key`; delivery may be retried.
- **Storage and keys:** credential encryption doesn't encrypt all activity,
  conversation or execution data. Protect disks, backups and logs. To
  [rotate the encryption key](deployment.md#rotate-secrets-and-upgrade), back up,
  stop writers and prepend a new base64-encoded 32-byte key to the existing
  comma-separated key ring. Follow the instructions for your Compose file.
  Only after successful rotation retire the old active keys and recreate
  the service. Keep earlier keys separately for older backups.
