import {
  Badge,
  Body1Strong,
  Button,
  Caption1,
  MessageBar,
  MessageBarBody,
  makeStyles,
  Switch,
  Tab,
  TabList,
  tokens,
} from "@fluentui/react-components";
import { ArrowSyncRegular } from "@fluentui/react-icons";
import { type ReactNode, useId, useState } from "react";
import { Link } from "react-router-dom";
import type { Execution, Dashboard as Overview } from "../../shared/index.js";
import { api } from "../api";
import { usePage, useResource, useSession } from "../hooks";
import { useMedia } from "../media";
import {
  EmptyState,
  Grid,
  type GridColumn,
  Page,
  Panel,
  QueryState,
  StatusBadge,
  Time,
  useUiStyles,
} from "../ui";
import { ExecutionChart, UsageChart } from "./console/DashboardCharts";
import { Metrics } from "./console/Metrics";

const useStyles = makeStyles({
  charts: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 25rem), 1fr))",
    gap: tokens.spacingHorizontalL,
  },
  list: {
    listStyleType: "none",
    margin: 0,
    padding: 0,
    overflowY: "auto",
    maxHeight: "22rem",
  },
  entry: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: tokens.spacingHorizontalS,
    paddingBlock: tokens.spacingVerticalS,
    ":not(:last-child)": { borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}` },
  },
  text: { display: "flex", flexDirection: "column", flex: "1 1 9rem", minWidth: 0, overflowWrap: "anywhere" },
});

function Entry({ title, detail, status }: { title: ReactNode; detail: ReactNode; status: ReactNode }) {
  const styles = useStyles();
  const ui = useUiStyles();
  return (
    <li className={styles.entry}>
      <div className={styles.text}>
        <Body1Strong>{title}</Body1Strong>
        <Caption1 className={ui.muted}>{detail}</Caption1>
      </div>
      {status}
    </li>
  );
}

function Operations({
  upcoming,
  connections,
  workers,
}: Pick<Overview, "upcoming" | "connections" | "workers">) {
  const styles = useStyles();
  const ui = useUiStyles();
  const healthy = workers.filter((worker) => worker.healthy).length;
  return (
    <div className={ui.columns}>
      <Panel title="Upcoming jobs" actions={<Link to="/automations">Automations</Link>}>
        {upcoming.length ? (
          <ul className={styles.list}>
            {upcoming.map((job) => (
              <Entry
                key={job.id}
                title={<Link to={`/automations?id=${job.id}`}>{job.name}</Link>}
                detail={
                  <>
                    Next run <Time value={job.nextRun} />
                  </>
                }
                status={<StatusBadge status={job.type} />}
              />
            ))}
          </ul>
        ) : (
          <EmptyState title="No scheduled runs" description="Set a schedule on an enabled automation." />
        )}
      </Panel>
      <Panel title="Connection health" actions={<Link to="/connections">Connections</Link>}>
        {connections.length ? (
          <ul className={styles.list}>
            {connections
              .toSorted((a, b) => Number(a.status === "connected") - Number(b.status === "connected"))
              .map((connection) => (
                <Entry
                  key={connection.id}
                  title={<Link to={`/connections?id=${connection.id}`}>{connection.name}</Link>}
                  detail={
                    connection.lastSuccess ? (
                      <>
                        Last success <Time value={connection.lastSuccess} />
                      </>
                    ) : (
                      "No recorded success"
                    )
                  }
                  status={<StatusBadge status={connection.status} />}
                />
              ))}
          </ul>
        ) : (
          <EmptyState title="No connections yet" description="Connect a service to monitor its health." />
        )}
      </Panel>
      <Panel
        title="Worker status"
        description={workers.length ? `${healthy} of ${workers.length} healthy` : undefined}
      >
        {workers.length ? (
          <ul className={styles.list}>
            {workers.map((worker) => (
              <Entry
                key={worker.id}
                title={worker.id}
                detail={
                  <>
                    Last heartbeat <Time value={worker.lastSeen} />
                  </>
                }
                status={<StatusBadge status={worker.healthy ? "healthy" : "unhealthy"} />}
              />
            ))}
          </ul>
        ) : (
          <MessageBar intent="warning">
            <MessageBarBody>
              No workers have checked in. A worker is required for scheduled runs and deliveries.
            </MessageBarBody>
          </MessageBar>
        )}
      </Panel>
    </div>
  );
}

function runColumns(compact: boolean): GridColumn<Execution>[] {
  return [
    {
      key: "name",
      label: "Execution",
      value: (row) => row.name,
      interactive: true,
      render: (row) => (
        <div>
          <Link to={`/history/${row.id}`}>{row.name}</Link>
          {row.dryRun && (
            <>
              {" "}
              <StatusBadge status="Dry run" />
            </>
          )}
          {compact && (
            <div>
              <Caption1>
                <Time value={row.createdAt} />
              </Caption1>
            </div>
          )}
        </div>
      ),
    },
    {
      key: "status",
      label: "Status",
      value: (row) => row.status,
      render: (row) => <StatusBadge status={row.status} />,
    },
    {
      key: "source",
      label: "Source",
      hidden: compact,
      interactive: true,
      value: (row) => row.source,
      render: (row) =>
        row.conversationId ? (
          <Link to={`/chat/${row.conversationId}`}>Agent chat</Link>
        ) : row.automationId ? (
          <Link to={`/automations?id=${row.automationId}`}>{row.source}</Link>
        ) : (
          row.source
        ),
    },
    {
      key: "created",
      label: "Created",
      hidden: compact,
      value: (row) => row.createdAt,
      render: (row) => <Time value={row.createdAt} />,
    },
    {
      key: "started",
      label: "Started",
      value: (row) => row.startedAt,
      render: (row) => <Time value={row.startedAt} />,
      hidden: true,
    },
    { key: "attempt", label: "Attempt", value: (row) => row.attempt, hidden: true },
  ];
}

export default function Dashboard() {
  const ui = useUiStyles();
  const styles = useStyles();
  const { timezone } = useSession().user.settings;
  const compact = useMedia("(max-width: 44rem)");
  const [live, setLive] = useState(true);
  const [running, setRunning] = useState(false);
  const tabs = useId();
  const refetchInterval = live ? 5000 : false;
  const dashboard = useResource(["dashboard", timezone], api.dashboard, { refetchInterval });
  const build = dashboard.data?.version;
  const [version, revision] = build?.split("+", 2) ?? [];
  const active = usePage(
    ["executions", "running"],
    (params, signal) => api.executions.list({ ...params, status: "running" }, signal),
    { enabled: running, refetchInterval },
  );

  return (
    <Page
      title="Dashboard"
      description={
        <div className={ui.row}>
          {version && (
            <Badge appearance="outline" color="informative" title={`Agent Automation ${build}`}>
              v{version}
              {revision && ` · ${revision.slice(0, 7)}`}
            </Badge>
          )}
          <span>
            {timezone}
            {dashboard.dataUpdatedAt > 0 && (
              <>
                {" "}
                · Updated <Time value={new Date(dashboard.dataUpdatedAt).toISOString()} />
              </>
            )}
          </span>
        </div>
      }
      actions={
        <>
          <Switch label="Live updates" checked={live} onChange={(_, { checked }) => setLive(checked)} />
          <Button
            icon={<ArrowSyncRegular />}
            disabled={dashboard.isFetching || active.query.isFetching}
            onClick={() => {
              void dashboard.refetch();
              if (running) void active.query.refetch();
            }}
          >
            Refresh
          </Button>
        </>
      }
    >
      <QueryState query={dashboard}>
        {(data) => (
          <>
            <Metrics data={data} />
            <div className={styles.charts}>
              <ExecutionChart history={data.history} />
              <UsageChart usage={data.usage} />
            </div>
            <TabList
              aria-label="Execution activity"
              className={ui.row}
              selectedValue={running ? "running" : "recent"}
              onTabSelect={(_, { value }) => setRunning(value === "running")}
            >
              <Tab id={`${tabs}-recent`} aria-controls={tabs} value="recent">
                Recent executions
              </Tab>
              <Tab id={`${tabs}-running`} aria-controls={tabs} value="running">
                Active agents and jobs ({data.running})
              </Tab>
            </TabList>
            <div role="tabpanel" id={tabs} aria-labelledby={`${tabs}-${running ? "running" : "recent"}`}>
              {running ? (
                <Grid
                  key={`running-${compact}`}
                  label="Active executions"
                  page={active}
                  columns={runColumns(compact)}
                  empty="No agents or jobs are currently running."
                  actions={<Link to="/history?status=running">Running jobs</Link>}
                />
              ) : (
                <Grid
                  key={`recent-${compact}`}
                  label="Recent executions"
                  items={data.recent}
                  columns={runColumns(compact)}
                  empty="No executions yet. Start an automation or chat with an agent to see a run."
                  actions={<Link to="/history">Execution history</Link>}
                />
              )}
            </div>
            <Operations upcoming={data.upcoming} connections={data.connections} workers={data.workers} />
          </>
        )}
      </QueryState>
    </Page>
  );
}
