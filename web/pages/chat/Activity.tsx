import {
  Body1Strong,
  Button,
  Caption1,
  MessageBar,
  MessageBarBody,
  makeStyles,
  mergeClasses,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { CheckmarkRegular, DismissRegular, StopRegular } from "@fluentui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { memo, useDeferredValue, useEffect } from "react";
import type { Approval, ExecutionDetail } from "../../../shared/index.js";
import { api } from "../../api";
import { useAction, useExecutionDetail, useExecutionStream, useResource } from "../../hooks";
import { ErrorState, QueryState, StatusBadge, Time, useUiStyles } from "../../ui";
import { Markdown } from "./Markdown";
import { SearchSources } from "./SearchSources";

const useStyles = makeStyles({
  activity: {
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalS,
    overflowWrap: "anywhere",
    "& summary": { cursor: "pointer", paddingBlock: tokens.spacingVerticalXS },
  },
  approval: {
    padding: tokens.spacingHorizontalM,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorStatusWarningBorder1}`,
    borderRadius: tokens.borderRadiusMedium,
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: tokens.spacingVerticalS,
  },
  data: { maxHeight: "15rem", overflowY: "auto" },
  progress: {
    position: "sticky",
    top: 0,
    zIndex: 1,
    backgroundColor: tokens.colorNeutralBackground1,
    paddingBlock: tokens.spacingVerticalXS,
  },
});

function Request({ request }: { request: Approval }) {
  const ui = useUiStyles();
  const styles = useStyles();
  const decide = useAction(
    (approve: boolean) => api.approvals.decide(request.id, approve),
    ["approvals", "executions", "dashboard", "notifications"],
    "Decision recorded",
  );
  return (
    <section className={styles.approval} aria-label="Approval required">
      <Body1Strong>Approval required · {request.action}</Body1Strong>
      <Caption1>
        Only this operation and these inputs will be authorized. Expires <Time value={request.expiresAt} />.
      </Caption1>
      <pre className={ui.code}>{JSON.stringify(request.details, null, 2)}</pre>
      <div className={ui.row}>
        <Button
          appearance="primary"
          icon={<CheckmarkRegular />}
          disabled={decide.isPending}
          onClick={() => decide.mutate(true)}
        >
          Approve
        </Button>
        <Button icon={<DismissRegular />} disabled={decide.isPending} onClick={() => decide.mutate(false)}>
          Reject
        </Button>
      </div>
      {decide.error && <ErrorState error={decide.error} />}
    </section>
  );
}

function PendingActions({ id }: { id: string }) {
  const requests = useResource(
    ["approvals", "chat", id],
    (signal) => api.approvals.list({ executionId: id, status: "pending" }, signal),
    { refetchInterval: 5000 },
  );
  return (
    <QueryState query={requests}>
      {({ items }) => items.map((request) => <Request key={request.id} request={request} />)}
    </QueryState>
  );
}

const RunDetails = memo(function RunDetails({ run }: { run: ExecutionDetail }) {
  const ui = useUiStyles();
  const styles = useStyles();
  const tools = run.steps.filter((step) => step.key.startsWith("tool:"));
  const counts = run.usage.flatMap(({ inputTokens, outputTokens }) =>
    inputTokens == null || outputTokens == null ? [] : [inputTokens + outputTokens],
  );
  const total = counts.length === run.usage.length ? counts.reduce((sum, n) => sum + n, 0) : undefined;
  return (
    <>
      {run.usage.length > 0 && (
        <details>
          <summary>
            <Caption1 className={ui.muted}>
              {Array.from(new Set(run.usage.map((u) => u.model))).join(", ")} ·{" "}
              {total?.toLocaleString() ?? "Unknown"} tokens
            </Caption1>
          </summary>
          {run.usage.map((call) => (
            <div key={call.id}>
              <strong>{call.model}</strong> · {call.inputTokens ?? "Unknown"} input ·{" "}
              {call.outputTokens ?? "Unknown"} output
              {" · "}
              {call.cachedTokens ?? "Unknown"} cached · {call.toolCalls} tool calls · {call.durationMs} ms
              {" · "}Estimated cost: {call.cost ?? "Unknown"}
              {call.limits && <pre className={ui.code}>{JSON.stringify(call.limits, null, 2)}</pre>}
            </div>
          ))}
        </details>
      )}
      {tools.map((tool) => (
        <SearchSources key={tool.key} tool={tool} />
      ))}
      {tools.length > 0 && <Body1Strong>Tool activity</Body1Strong>}
      {tools.map((tool) => (
        <details key={tool.key}>
          <summary>
            {tool.key.split(":").at(-1)} <StatusBadge status={tool.status} />
            {tool.durationMs != null && <Caption1> · {tool.durationMs} ms</Caption1>}
          </summary>
          <div className={styles.data}>
            <Caption1>Input</Caption1>
            <pre className={ui.code}>{JSON.stringify(tool.input, null, 2)}</pre>
            {tool.output != null && (
              <>
                <Caption1>Output</Caption1>
                <pre className={ui.code}>{JSON.stringify(tool.output, null, 2)}</pre>
              </>
            )}
            {tool.error && <ErrorState error={new Error(tool.error)} />}
          </div>
        </details>
      ))}
    </>
  );
});

export function EarlierActivity({ id }: { id: string }) {
  const query = useExecutionDetail(id);
  const styles = useStyles();
  return (
    <QueryState query={query}>
      {(run) => (
        <div className={styles.activity}>
          <div>
            <StatusBadge status={run.status} />
          </div>
          {run.error && <ErrorState error={new Error(run.error)} />}
          <RunDetails run={run} />
        </div>
      )}
    </QueryState>
  );
}

export function Activity({ run, answered }: { run: ExecutionDetail; answered: boolean }) {
  const ui = useUiStyles();
  const styles = useStyles();
  const client = useQueryClient();
  const live = !run.finishedAt;
  const stream = useExecutionStream(run.id, live);
  const { events } = stream;
  const update = events.findLast((e) => e.type !== "delta");
  const approval = events.findLast((e) => e.type.startsWith("approval."));
  const change = events.findLast(
    (e) =>
      e.type.startsWith("tool.") ||
      e.type.startsWith("approval") ||
      ["running", "queued", "waiting"].includes(e.type),
  );
  const text = useDeferredValue(
    events
      .filter((e) => e.type === "delta")
      .map((e) => e.message)
      .join(""),
  );
  const stop = useAction(
    api.executions.cancel,
    ["executions", "approvals", "dashboard"],
    "Cancellation requested",
  );
  const stopping = stop.isPending || stop.isSuccess || update?.type === "cancel.requested";

  // Fetch durable tool inputs, outcomes and usage on state changes, not on each token.
  useEffect(() => {
    if (!live || stream.done || !change) return;
    void client.invalidateQueries({ queryKey: ["executions", run.id] });
    if (change.type.startsWith("approval"))
      void client.invalidateQueries({ queryKey: ["approvals", "chat", run.id] });
  }, [client, run.id, live, stream.done, change]);

  return (
    <div className={styles.activity}>
      <div className={mergeClasses(ui.row, live && styles.progress)}>
        <div className={ui.row} role="status">
          {live && <Spinner size="tiny" />}
          <StatusBadge status={run.status} label={live && stopping ? "Stopping…" : undefined} />
          {live && update && <Caption1 className={ui.muted}>{update.message}</Caption1>}
        </div>
        {live && run.source === "chat" && (
          <Button size="small" icon={<StopRegular />} disabled={stopping} onClick={() => stop.mutate(run.id)}>
            Stop
          </Button>
        )}
      </div>
      {stop.error && <ErrorState error={stop.error} />}
      {stream.error && live && <ErrorState error={stream.error} onRetry={stream.retry} />}
      {run.error && (
        <MessageBar intent={live ? "warning" : "error"}>
          <MessageBarBody>{run.error}</MessageBarBody>
        </MessageBar>
      )}
      {live && !stopping && (run.status === "approval" || approval?.type === "approval.requested") && (
        <PendingActions id={run.id} />
      )}
      <RunDetails run={run} />
      {run.source === "chat" && !answered && text && (
        <div aria-busy={live}>
          {!live && run.status !== "succeeded" && <Caption1>Incomplete response · not saved</Caption1>}
          <Markdown content={text} />
        </div>
      )}
    </div>
  );
}
