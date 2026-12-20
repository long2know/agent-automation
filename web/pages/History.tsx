import {
  Body1Strong,
  Button,
  Caption1,
  MessageBar,
  MessageBarBody,
  makeStyles,
  ProgressBar,
  Select,
  tokens,
} from "@fluentui/react-components";
import { ArrowLeftRegular, DismissCircleRegular, RecordRegular } from "@fluentui/react-icons";
import { useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  type Execution,
  type ExecutionDetail,
  type ExecutionEvent,
  executionStatus,
} from "../../shared/index.js";
import { api } from "../api";
import { useAction, useExecutionDetail, useExecutionStream, usePage, useSession } from "../hooks";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Grid,
  Page,
  Panel,
  QueryState,
  StatusBadge,
  Time,
  useUiStyles,
} from "../ui";
import { ApprovalQueue } from "./Approvals";

const useStyles = makeStyles({
  timeline: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
    listStyleType: "none",
    margin: 0,
    padding: 0,
  },
  event: {
    display: "grid",
    gridTemplateColumns: "7.5rem minmax(0,1fr)",
    gap: tokens.spacingHorizontalS,
    overflowWrap: "anywhere",
    alignItems: "baseline",
    "@media (max-width: 36rem)": { gridTemplateColumns: "1fr", gap: tokens.spacingVerticalXXS },
  },
  moment: {
    display: "flex",
    alignItems: "center",
    gap: tokens.spacingHorizontalXS,
    color: tokens.colorNeutralForeground2,
  },
  dot: { color: tokens.colorBrandForeground1 },
  details: {
    borderTop: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    paddingBlockStart: tokens.spacingVerticalM,
    overflowWrap: "anywhere",
  },
  summary: { cursor: "pointer", color: tokens.colorNeutralForeground1 },
});

function duration(ms: number | null) {
  if (ms === null) return "—";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60000)} min ${Math.floor((ms % 60000) / 1000)} s`;
}

function Cancel({ run }: { run: Execution }) {
  const [open, setOpen] = useState(false);
  const action = useAction(
    (id: string) => api.executions.cancel(id),
    ["executions", "dashboard", "approvals"],
    "Cancellation requested",
  );
  if (run.finishedAt) return null;
  return (
    <>
      <Button icon={<DismissCircleRegular />} onClick={() => setOpen(true)}>
        Cancel run
      </Button>
      <ConfirmDialog
        open={open}
        title="Cancel this run?"
        confirmLabel="Cancel run"
        message={`Stop ${run.name}. Completed actions cannot be undone.`}
        error={action.error}
        busy={action.isPending}
        onCancel={() => setOpen(false)}
        onConfirm={() => action.mutate(run.id, { onSuccess: () => setOpen(false) })}
      />
    </>
  );
}

function Timeline({ events }: { events: ExecutionEvent[] }) {
  const { user } = useSession();
  const ui = useUiStyles();
  const styles = useStyles();
  const format = useMemo(
    () =>
      new Intl.DateTimeFormat(undefined, {
        timeZone: user.settings.timezone,
        timeStyle: "medium",
      }),
    [user.settings.timezone],
  );
  const items = useMemo(() => {
    const list: ExecutionEvent[] = [];
    for (const event of events) {
      const last = list.at(-1);
      if (event.type === "delta" && last?.type === "delta") last.message += event.message;
      else list.push({ ...event });
    }
    return list;
  }, [events]);
  if (!items.length)
    return (
      <EmptyState
        title="No events yet"
        description="Events will appear here as the worker processes the run."
      />
    );
  return (
    <ol className={styles.timeline}>
      {items.map((event) => (
        <li key={event.id} className={styles.event}>
          <div className={styles.moment}>
            <RecordRegular aria-hidden className={styles.dot} />
            <Caption1>
              <time dateTime={event.createdAt} title={event.createdAt}>
                {format.format(new Date(event.createdAt))}
              </time>
            </Caption1>
          </div>
          {event.type === "delta" || event.data != null ? (
            <details>
              <summary className={styles.summary}>
                {event.type === "delta" ? "Model response" : event.message}
              </summary>
              <pre className={ui.code}>
                {event.type === "delta" ? event.message : JSON.stringify(event.data, null, 2)}
              </pre>
            </details>
          ) : (
            <span>{event.message}</span>
          )}
        </li>
      ))}
    </ol>
  );
}

function StepDetails({ run }: { run: ExecutionDetail }) {
  const ui = useUiStyles();
  const styles = useStyles();
  return (
    <>
      {run.steps.length > 0 && (
        <Panel title="Steps and tool calls">
          {run.steps.map((step) => (
            <details key={step.key} className={styles.details}>
              <summary className={styles.summary}>
                <Body1Strong>
                  {step.key.startsWith("tool:") ? `Tool · ${step.key.split(":").at(-1)}` : step.key}
                </Body1Strong>{" "}
                <StatusBadge status={step.status} /> <Caption1>{duration(step.durationMs)}</Caption1>
              </summary>
              {step.error && (
                <MessageBar intent="error">
                  <MessageBarBody>{step.error}</MessageBarBody>
                </MessageBar>
              )}
              <div className={ui.columns}>
                <div>
                  <h3>Input</h3>
                  <pre className={ui.code}>{JSON.stringify(step.input, null, 2)}</pre>
                </div>
                {step.output != null && (
                  <div>
                    <h3>Output</h3>
                    <pre className={ui.code}>{JSON.stringify(step.output, null, 2)}</pre>
                  </div>
                )}
              </div>
            </details>
          ))}
        </Panel>
      )}
      {run.result != null && (
        <Panel title="Result">
          <pre className={ui.code}>{JSON.stringify(run.result, null, 2)}</pre>
        </Panel>
      )}
      {run.usage.length > 0 && (
        <Panel title="Model usage" description="Unavailable measurements are shown as unknown.">
          {run.usage.map((usage) => (
            <details key={usage.id} className={styles.details}>
              <summary className={styles.summary}>
                {usage.model} · {usage.inputTokens ?? "Unknown"} input · {usage.outputTokens ?? "Unknown"}{" "}
                output · {duration(usage.durationMs)}
              </summary>
              <pre className={ui.code}>{JSON.stringify(usage, null, 2)}</pre>
            </details>
          ))}
        </Panel>
      )}
    </>
  );
}

function Details({ id }: { id: string }) {
  const navigate = useNavigate();
  const stream = useExecutionStream(id);
  const query = useExecutionDetail(id);
  const ui = useUiStyles();
  return (
    <QueryState query={query}>
      {(run) => (
        <Page
          title={run.name}
          description={`${run.dryRun ? "Dry run · " : ""}${run.source} · ${run.id}`}
          actions={
            <>
              <Button icon={<ArrowLeftRegular />} onClick={() => navigate("/history")}>
                History
              </Button>
              <Cancel run={run} />
            </>
          }
        >
          <Panel>
            <div className={ui.row}>
              <StatusBadge status={run.status} />
              <span>Attempt {run.attempt}</span>
              <span>
                Created <Time value={run.createdAt} />
              </span>
              {run.startedAt && (
                <span>
                  Started <Time value={run.startedAt} />
                </span>
              )}
              {run.finishedAt && (
                <span>
                  Finished <Time value={run.finishedAt} />
                </span>
              )}
              {run.automationId && <Link to={`/automations?id=${run.automationId}`}>Automation</Link>}
              {run.conversationId && <Link to={`/chat/${run.conversationId}`}>Conversation</Link>}
            </div>
            {run.status === "running" && <ProgressBar aria-label="Execution running" />}
            {run.error && (
              <MessageBar intent={run.finishedAt ? "error" : "warning"}>
                <MessageBarBody>{run.error}</MessageBarBody>
              </MessageBar>
            )}
          </Panel>
          {run.status === "approval" && <ApprovalQueue executionId={run.id} />}
          <Panel
            title="Timeline"
            description={
              stream.done ? "Event history" : stream.error ? "Connection interrupted" : "Live updates"
            }
          >
            {stream.error && <ErrorState error={stream.error} onRetry={stream.retry} />}
            <Timeline events={stream.events} />
          </Panel>
          <StepDetails run={run} />
        </Page>
      )}
    </QueryState>
  );
}

function Executions() {
  const [search, setSearch] = useSearchParams();
  const automationId = search.get("automationId") ?? undefined;
  const status = executionStatus.options.find((option) => option === search.get("status"));
  const page = usePage(
    ["executions", status, automationId],
    (p, s) => api.executions.list({ ...p, status, automationId }, s),
    { refetchInterval: 5000 },
  );
  const ui = useUiStyles();
  return (
    <Page title="Execution history" description="Review runs, inspect tool calls and follow live progress.">
      <Grid
        page={page}
        label="Execution history"
        empty="No matching runs. Start an automation or invoke a connector to see its progress."
        actions={
          <>
            {automationId && <Link to="/history">Show all jobs</Link>}
            <Select
              aria-label="Execution status"
              value={status ?? ""}
              onChange={(_, data) => {
                page.setParams((p) => ({ ...p, offset: 0 }));
                const next = new URLSearchParams(search);
                if (data.value) next.set("status", data.value);
                else next.delete("status");
                setSearch(next);
              }}
            >
              <option value="">All statuses</option>
              {executionStatus.options.map((option) => (
                <option key={option} value={option}>
                  {option[0].toUpperCase() + option.slice(1)}
                </option>
              ))}
            </Select>
          </>
        }
        columns={[
          {
            key: "name",
            label: "Run",
            value: (r) => r.name,
            interactive: true,
            render: (r) => (
              <div className={ui.row}>
                <Link to={`/history/${r.id}`}>{r.name}</Link>
                {r.dryRun && <StatusBadge status="Dry run" />}
              </div>
            ),
          },
          {
            key: "status",
            label: "Status",
            value: (r) => r.status,
            render: (r) => <StatusBadge status={r.status} />,
          },
          { key: "source", label: "Trigger", value: (r) => r.source },
          {
            key: "created",
            label: "Created",
            value: (r) => r.createdAt,
            render: (r) => <Time value={r.createdAt} />,
          },
          {
            key: "duration",
            label: "Duration",
            value: (r) =>
              r.startedAt && r.finishedAt ? Date.parse(r.finishedAt) - Date.parse(r.startedAt) : null,
            render: (r) =>
              duration(
                r.startedAt && r.finishedAt ? Date.parse(r.finishedAt) - Date.parse(r.startedAt) : null,
              ),
          },
          { key: "attempt", label: "Attempt", value: (r) => r.attempt, hidden: true },
          {
            key: "actions",
            label: "Actions",
            interactive: true,
            render: (r) => (r.finishedAt ? <Link to={`/history/${r.id}`}>Details</Link> : <Cancel run={r} />),
          },
        ]}
      />
    </Page>
  );
}

export default function History() {
  const { id } = useParams();
  return id ? <Details id={id} /> : <Executions />;
}
