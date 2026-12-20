import { Body1Strong, Button, Caption1 } from "@fluentui/react-components";
import { AddRegular, ArrowSyncRegular } from "@fluentui/react-icons";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import type { Automation } from "../../shared/index.js";
import { api } from "../api";
import { usePage, useSession } from "../hooks";
import { ErrorState, Grid, type GridColumn, Page, StatusBadge, Time, useUiStyles } from "../ui";
import { Actions } from "./automation/Actions";
import { isSync, typeLabels } from "./automation/definitions";
import { Editor } from "./automation/Editor";
import { useAgents, useConnections, useEditorStyles } from "./automation/Fields";
import { describeTrigger } from "./automation/Schedule";

function duration(ms: number | null) {
  if (ms === null) return "—";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60000)} min ${Math.floor((ms % 60000) / 1000)} s`;
}

export default function Automations() {
  const { pathname, search } = useLocation();
  const [, setParams] = useSearchParams();
  const { user } = useSession();
  const ui = useUiStyles();
  const styles = useEditorStyles();
  const workflows = pathname.replace(/\/$/, "") === "/workflows";
  const title = workflows ? "Workflows" : "Automations";
  const page = usePage(
    ["automations", title],
    (params, signal) =>
      api.automations.list(
        {
          ...params,
          scope: workflows ? "workflows" : undefined,
        },
        signal,
      ),
    {
      refetchInterval: 30000,
    },
  );
  const rows = page.query.data?.items ?? [];
  const agents = useAgents(rows.some((job) => job.steps.some((step) => step.kind === "agent")));
  const connections = useConnections(
    rows.some((job) => job.steps.some((step) => "connectionId" in step || "channelId" in step)),
  );
  const agentNames = new Map(agents.data?.map((agent) => [agent.id, agent.name]));
  const connectionNames = new Map(connections.data?.map((connection) => [connection.id, connection.name]));
  const owner = (job: Automation) => (job.ownerId === user.id ? user.name : job.ownerId);

  function integrations(job: Automation) {
    const names = new Set<string>();
    for (const step of job.steps) {
      if (step.kind === "agent") names.add(agentNames.get(step.agentId) ?? "Agent");
      if (step.kind === "health") names.add(connectionNames.get(step.connectionId) ?? "Connection");
      if (step.kind === "notify")
        names.add(step.channelId ? (connectionNames.get(step.channelId) ?? "Webhook") : "In-app");
      if (step.kind === "tool") {
        const connection = step.connectionId && connectionNames.get(step.connectionId);
        if (isSync(step.tool)) {
          const destination =
            typeof step.input.destinationId === "string" && connectionNames.get(step.input.destinationId);
          names.add(`${connection || "Strava"} → ${destination || "Endurain"}`);
        } else names.add(connection ? `${connection} · ${step.tool}` : step.tool);
      }
    }
    return [...names].join(", ") || "Built-in steps";
  }

  const columns: GridColumn<Automation>[] = [
    {
      key: "name",
      label: "Name",
      value: (job) => job.name,
      interactive: true,
      render: (job) => (
        <div className={styles.compact}>
          <Body1Strong>
            <Link to={`?id=${job.id}`}>{job.name}</Link>
          </Body1Strong>
          <Caption1 className={ui.muted}>
            {typeLabels[job.type]}
            {job.steps.length > 1 && ` · ${job.steps.length} steps`} · {owner(job)}
          </Caption1>
        </div>
      ),
    },
    {
      key: "enabled",
      label: "Status",
      value: (job) => job.enabled,
      render: (job) => <StatusBadge status={job.enabled ? "enabled" : "paused"} />,
    },
    {
      key: "schedule",
      label: "Schedule",
      value: (job) => describeTrigger(job.trigger),
      render: ({ trigger }) => (
        <div className={styles.compact}>
          {describeTrigger(trigger)}
          {(trigger.cron || trigger.at) && <Caption1 className={ui.muted}>{trigger.timezone}</Caption1>}
        </div>
      ),
    },
    { key: "services", label: "Agent / integration", value: integrations },
    {
      key: "last",
      label: "Last execution",
      value: (job) => job.lastRun,
      interactive: true,
      render: (job) =>
        job.lastRun ? (
          <div className={styles.compact}>
            <Link to={`/history?automationId=${job.id}`}>
              <Time value={job.lastRun} />
            </Link>
            <div className={ui.row}>
              {job.lastStatus && <StatusBadge status={job.lastStatus} />}
              <Caption1 className={ui.muted}>{duration(job.lastDurationMs)}</Caption1>
            </div>
          </div>
        ) : (
          "Not run yet"
        ),
    },
    {
      key: "next",
      label: "Next execution",
      value: (job) => job.nextRun,
      render: (job) => <Time value={job.nextRun} />,
    },
    { key: "type", label: "Type", value: (job) => typeLabels[job.type], hidden: true },
    { key: "owner", label: "Owner", value: owner, hidden: true },
    { key: "result", label: "Last result", value: (job) => job.lastStatus, hidden: true },
    {
      key: "duration",
      label: "Duration",
      value: (job) => job.lastDurationMs,
      render: (job) => duration(job.lastDurationMs),
      hidden: true,
    },
    { key: "actions", label: "Actions", interactive: true, render: (job) => <Actions job={job} /> },
  ];

  return (
    <Page
      title={title}
      description={
        workflows ? (
          <>
            Combine operations, agents and approvals. <Link to="/automations">All automations</Link>
          </>
        ) : (
          "Manage scheduled jobs, agent prompts and multi-step workflows."
        )
      }
      actions={
        <Button
          appearance="primary"
          icon={<AddRegular />}
          onClick={() => setParams({ new: workflows ? "workflow" : "choose" })}
        >
          {workflows ? "New workflow" : "New automation"}
        </Button>
      }
    >
      {agents.error && <ErrorState error={agents.error} onRetry={() => agents.refetch()} />}
      {connections.error && <ErrorState error={connections.error} onRetry={() => connections.refetch()} />}
      <Grid
        label={title}
        page={page}
        columns={columns}
        empty={
          workflows
            ? "No workflows yet. Create a workflow to connect your first steps."
            : "No automations yet. Create one to schedule a task or run it on demand."
        }
        actions={
          <Button
            icon={<ArrowSyncRegular />}
            disabled={page.query.isFetching}
            onClick={() => page.query.refetch()}
          >
            Refresh
          </Button>
        }
      />
      <Editor key={search} />
    </Page>
  );
}
