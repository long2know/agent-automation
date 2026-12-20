import { HorizontalBarChart, ResponsiveContainer, VerticalStackedBarChart } from "@fluentui/react-charts";
import { Body1Strong, Button, Caption1, Select, tokens } from "@fluentui/react-components";
import { TableRegular } from "@fluentui/react-icons";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { Dashboard } from "../../../shared/index.js";
import { EditorDrawer, EmptyState, Grid, Panel, useUiStyles } from "../../ui";
import { measurement } from "./Metrics";

// The API already groups by the user's calendar day, so don't shift dates by the browser's offset.
const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" });

export function ExecutionChart({ history }: Pick<Dashboard, "history">) {
  const [days, setDays] = useState(14);
  const [open, setOpen] = useState(false);
  const rows = history.slice(-days);
  const successes = rows.reduce((total, row) => total + row.succeeded, 0);
  const failures = rows.reduce((total, row) => total + row.failed, 0);
  const points = rows.map(({ day, succeeded, failed }) => {
    const date = new Date(day);
    const label = dayFormat.format(date);
    return {
      xAxisPoint: date,
      xAxisCalloutData: label,
      stackCallOutAccessibilityData: { ariaLabel: `${label}: ${succeeded} succeeded, ${failed} failed` },
      chartData: [
        { legend: "Succeeded", data: succeeded, color: tokens.colorBrandBackground },
        { legend: "Failed", data: failed, color: tokens.colorStatusDangerForeground1 },
      ],
    };
  });
  return (
    <Panel
      title="Execution history"
      description={`${measurement(successes)} succeeded · ${measurement(failures)} failed`}
      actions={
        <>
          <Select
            size="small"
            aria-label="Execution history period"
            value={String(days)}
            onChange={(_, { value }) => setDays(Number(value))}
          >
            <option value="7">7 days</option>
            <option value="14">14 days</option>
          </Select>
          <Button
            size="small"
            icon={<TableRegular />}
            aria-label="View execution history data"
            onClick={() => setOpen(true)}
          >
            Data
          </Button>
        </>
      }
    >
      {successes + failures > 0 ? (
        <ResponsiveContainer height={232} minWidth={0}>
          <VerticalStackedBarChart
            data={points}
            svgProps={{ "aria-label": `Daily successful and failed executions, last ${days} days` }}
            isCalloutForStack
            onRenderCalloutPerStack={(point) =>
              point ? (
                <div>
                  <Body1Strong>{point.xAxisCalloutData}</Body1Strong>
                  {point.chartData.map(({ legend, data }) => (
                    <div key={legend}>
                      {legend}: {data.toLocaleString()}
                    </div>
                  ))}
                </div>
              ) : null
            }
            useUTC
            tickFormat="%b %d"
            xAxisTickCount={4}
            roundedTicks
            hideLabels
            barCornerRadius={3}
          />
        </ResponsiveContainer>
      ) : (
        <EmptyState
          title="No results in this period"
          description="Completed runs will appear here."
          actions={<Link to="/automations">Browse automations</Link>}
        />
      )}
      {open && (
        <EditorDrawer open title={`Execution history · ${days} days`} onClose={() => setOpen(false)}>
          <Grid
            label="Daily results"
            items={rows}
            rowId={(row) => row.day}
            columns={[
              {
                key: "day",
                label: "Date",
                value: (row) => row.day,
                render: (row) => dayFormat.format(new Date(row.day)),
              },
              { key: "succeeded", label: "Succeeded", value: (row) => row.succeeded },
              { key: "failed", label: "Failed", value: (row) => row.failed },
            ]}
          />
        </EditorDrawer>
      )}
    </Panel>
  );
}

const metrics = [
  { key: "calls", label: "Calls" },
  { key: "tokens", label: "Tokens" },
  { key: "cost", label: "Estimated cost" },
] as const;

export function UsageChart({ usage }: Pick<Dashboard, "usage">) {
  const ui = useUiStyles();
  const [metric, setMetric] = useState<(typeof metrics)[number]>(metrics[0]);
  const [open, setOpen] = useState(false);
  const reported = usage.flatMap((row) => {
    const value = row[metric.key];
    return value == null ? [] : [{ model: row.model, value }];
  });
  const top = reported.sort((a, b) => b.value - a.value).slice(0, 5);
  const missing = usage.length - reported.length;
  const isCost = metric.key === "cost";
  // The chart needs a positive scale even when every reported measurement is zero.
  const scale = top[0]?.value || 1;
  const points = top.map(({ model, value }) => {
    const text = measurement(value, isCost);
    return {
      chartTitle: isCost ? `${text} · ${model}` : model,
      chartData: [
        {
          legend: model,
          color: tokens.colorBrandBackground,
          horizontalBarChartdata: { x: value, total: scale },
          yAxisCalloutData: `${metric.label}: ${text}`,
          callOutAccessibilityData: { ariaLabel: `${model}, ${metric.label}: ${text}` },
        },
      ],
    };
  });
  return (
    <Panel
      title="Model usage"
      description="Last 14 days · Up to five models"
      actions={
        <>
          <Select
            size="small"
            aria-label="Model usage metric"
            value={metric.key}
            onChange={(_, { value }) => setMetric(metrics.find((option) => option.key === value) ?? metric)}
          >
            {metrics.map(({ key, label }) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </Select>
          <Button
            size="small"
            icon={<TableRegular />}
            aria-label="View model usage data"
            onClick={() => setOpen(true)}
          >
            Data
          </Button>
        </>
      }
    >
      {points.length ? (
        <>
          <HorizontalBarChart chartDataMode={isCost ? "hidden" : "default"} data={points} />
          {missing > 0 && (
            <Caption1 className={ui.muted}>
              {metric.label} unknown for {missing} {missing === 1 ? "model" : "models"}. See Data for details.
            </Caption1>
          )}
        </>
      ) : usage.length ? (
        <EmptyState
          title={`${metric.label} unknown`}
          description="No model has a complete total for this period."
        />
      ) : (
        <EmptyState
          title="No model calls yet"
          description="Only reported usage appears here."
          actions={<Link to="/providers">Manage AI providers</Link>}
        />
      )}
      {open && (
        <EditorDrawer open title="Model usage · 14 days" onClose={() => setOpen(false)}>
          <div className={ui.stack}>
            <span className={ui.muted}>
              Up to 20 models by call count. Incomplete totals are unknown. Estimated costs use configured
              rates.
            </span>
            <Grid
              label="Model usage"
              items={usage}
              rowId={(row) => row.model}
              columns={[
                { key: "model", label: "Model", value: (row) => row.model },
                { key: "calls", label: "Calls", value: (row) => row.calls },
                {
                  key: "tokens",
                  label: "Tokens",
                  value: (row) => row.tokens,
                  render: (row) => measurement(row.tokens),
                },
                {
                  key: "cost",
                  label: "Estimated cost",
                  value: (row) => row.cost,
                  render: (row) => measurement(row.cost, true),
                },
              ]}
            />
          </div>
        </EditorDrawer>
      )}
    </Panel>
  );
}
