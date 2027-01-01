import { Body1Strong, Button, MessageBar, MessageBarBody, ProgressBar } from "@fluentui/react-components";
import { ArrowLeftRegular, PlayRegular } from "@fluentui/react-icons";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { z } from "zod";
import { activitySchema, type SyncInput, type SyncResult } from "../../../shared/index.js";
import { api } from "../../api";
import { useAction, useExecutionDetail, useExecutionStream } from "../../hooks";
import { ConfirmDialog, ErrorState, Grid, Panel, QueryState, StatusBadge, useUiStyles } from "../../ui";
import type { AccountPair } from "./accounts";

const count = z.int().nonnegative();
const resultSchema = z.object({
  syncedCount: count,
  skippedCount: count,
  errorCount: count,
  activities: z.array(
    z.object({
      stravaId: activitySchema.shape.stravaId,
      title: z.string(),
      status: z.string(),
      activityId: z.string().optional(),
    }),
  ),
}) satisfies z.ZodType<SyncResult>;
const output = z.object({ tool: resultSchema });

type Plan = AccountPair & { input: SyncInput };

function ReviewedPlan({ source, destination, input, result }: Plan & { result: SyncResult }) {
  const ui = useUiStyles();
  const [confirm, setConfirm] = useState(false);
  const navigate = useNavigate();
  const sync = useAction(
    () => api.runTool({ name: "fitness.syncActivities", connectionId: source.id, input, dryRun: false }),
    ["executions", "dashboard", "fitness"],
  );
  const ready = result.activities.filter((item) => item.status === "ready").length;
  const downloads = result.activities.filter((item) => item.status === "download_on_sync").length;
  const pending = result.activities.filter((item) =>
    ["pending_metadata", "awaiting_import"].includes(item.status),
  ).length;
  return (
    <>
      <div className={ui.row} aria-live="polite">
        <Body1Strong>Ready: {ready}</Body1Strong>
        {downloads > 0 && <span>Download on sync: {downloads}</span>}
        <span>Resumable: {pending}</span>
        <span>Skipped: {result.skippedCount}</span>
        <span>Need attention: {result.errorCount}</span>
      </div>
      {result.errorCount > 0 && (
        <MessageBar intent="warning">
          <MessageBarBody>
            Check missing originals and unresolved imports before continuing. Upload files or reconcile
            existing activities in Sync records, then preview again.
          </MessageBarBody>
        </MessageBar>
      )}
      <Grid
        label="Preview activities"
        items={result.activities}
        rowId={(item) => item.stravaId}
        empty="No matching activities. Change the filters or upload an original."
        columns={[
          { key: "title", label: "Activity", value: (item) => item.title },
          { key: "stravaId", label: "Strava ID", value: (item) => item.stravaId },
          {
            key: "status",
            label: "Plan",
            value: (item) => item.status,
            render: (item) => <StatusBadge status={item.status} />,
          },
          { key: "activityId", label: "Endurain ID", value: (item) => item.activityId },
        ]}
      />
      <div className={ui.actions}>
        <Button
          icon={<PlayRegular />}
          appearance="primary"
          disabled={ready + pending + downloads === 0}
          onClick={() => {
            sync.reset();
            setConfirm(true);
          }}
        >
          Run sync
        </Button>
      </div>
      <ConfirmDialog
        open={confirm}
        title="Start live synchronization?"
        message={
          <div className={ui.stack}>
            <Body1Strong>
              {source.name} → {destination.name}
            </Body1Strong>
            <span>
              The worker will check these filters again and import eligible activities into Endurain. Matches
              may have changed since preview. Unfinished imports can resume.
            </span>
            <span>
              {input.updateExisting
                ? "Previously synchronized activities may be updated."
                : "Previously synchronized activities will be skipped."}
            </span>
          </div>
        }
        confirmLabel="Start sync"
        busy={sync.isPending}
        error={sync.error}
        onCancel={() => setConfirm(false)}
        onConfirm={() => sync.mutate(undefined, { onSuccess: (run) => navigate(`/history/${run.id}`) })}
      />
    </>
  );
}

export function Preview({
  executionId,
  onBack,
  onSchedule,
  ...plan
}: Plan & { executionId: string; onBack: () => void; onSchedule: (input: SyncInput) => void }) {
  const ui = useUiStyles();
  const stream = useExecutionStream(executionId);
  const execution = useExecutionDetail(executionId);
  return (
    <Panel
      title="Sync preview"
      description={`${plan.source.name} → ${plan.destination.name} · Dry run only. Nothing has been imported.`}
      actions={
        <>
          <Link to={`/history/${executionId}`}>View dry run</Link>
          <Button onClick={() => onSchedule(plan.input)}>Schedule sync</Button>
          <Button icon={<ArrowLeftRegular />} onClick={onBack}>
            Edit filters
          </Button>
        </>
      }
    >
      <details>
        <summary>Reviewed settings</summary>
        <pre className={ui.code}>{JSON.stringify(plan.input, null, 2)}</pre>
      </details>
      <QueryState query={execution}>
        {(run) => {
          if (run.status === "failed" || run.status === "cancelled") {
            return (
              <ErrorState
                error={new Error(run.error || `Preview ${run.status}. Edit filters to try again.`)}
              />
            );
          }
          if (run.status !== "succeeded") {
            return (
              <>
                <div aria-live="polite" className={ui.row}>
                  <StatusBadge status={run.status} />
                  <span>{stream.events.at(-1)?.message}</span>
                </div>
                <ProgressBar aria-label="Preparing sync preview" />
                {stream.error && <ErrorState error={stream.error} onRetry={stream.retry} />}
              </>
            );
          }
          const parsed = output.safeParse(run.result);
          if (!run.dryRun || run.name !== "fitness.previewSync" || !parsed.success) {
            return (
              <ErrorState
                error={
                  new Error("The preview returned an unexpected result. Check the dry run before continuing.")
                }
              />
            );
          }
          return <ReviewedPlan {...plan} result={parsed.data.tool} />;
        }}
      </QueryState>
    </Panel>
  );
}
