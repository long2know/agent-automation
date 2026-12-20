import { Avatar, Body1Strong, Button, Caption1, Tab, TabList } from "@fluentui/react-components";
import { ArrowSyncRegular, PersonAvailableRegular, PersonProhibitedRegular } from "@fluentui/react-icons";
import { useId, useState } from "react";
import type { ManagedUser } from "../../shared/index.js";
import { api } from "../api";
import { useAction, usePage, useSession } from "../hooks";
import { useMedia } from "../media";
import { ConfirmDialog, Grid, Page, StatusBadge, Time, useUiStyles } from "../ui";
import { PlatformSettings } from "./console/PlatformSettings";

function Users() {
  const ui = useUiStyles();
  const { user } = useSession();
  const compact = useMedia("(max-width: 48rem)");
  const users = usePage(["admin", "users"], api.admin.users);
  const [target, setTarget] = useState<ManagedUser>();
  const change = useAction(
    ({ id, enabled }: ManagedUser) => api.admin.setEnabled(id, !enabled),
    ["admin", "dashboard", "connections"],
    "User access updated",
  );
  return (
    <>
      <Grid
        key={compact ? "compact" : "full"}
        label="Users"
        page={users}
        empty="Users appear here when they first sign in through Authentik."
        actions={
          <Button
            icon={<ArrowSyncRegular />}
            disabled={users.query.isFetching}
            onClick={() => users.query.refetch()}
          >
            Refresh
          </Button>
        }
        columns={[
          {
            key: "name",
            label: "User",
            value: (row) => row.name,
            render: (row) => (
              <div className={ui.row}>
                {!compact && <Avatar name={row.name} size={28} />}
                <Body1Strong>{row.name}</Body1Strong>
                {compact && <StatusBadge status={row.enabled ? "enabled" : "disabled"} />}
              </div>
            ),
          },
          {
            key: "role",
            label: "Role",
            value: (row) => (row.admin ? "Administrator" : "Member"),
            hidden: compact,
          },
          {
            key: "status",
            label: "Status",
            hidden: compact,
            value: (row) => row.enabled,
            render: (row) => <StatusBadge status={row.enabled ? "enabled" : "disabled"} />,
          },
          { key: "id", label: "User ID", value: (row) => row.id, hidden: compact },
          {
            key: "actions",
            label: "Access",
            interactive: true,
            render: (row) =>
              row.id === user.id ? (
                <span className={ui.muted}>Your account</span>
              ) : (
                <Button
                  icon={row.enabled ? <PersonProhibitedRegular /> : <PersonAvailableRegular />}
                  aria-label={`${row.enabled ? "Disable" : "Enable"} ${row.name}`}
                  onClick={() => {
                    change.reset();
                    setTarget(row);
                  }}
                >
                  {row.enabled ? "Disable" : "Enable"}
                </Button>
              ),
          },
        ]}
      />
      {target && (
        <ConfirmDialog
          open
          title={`${target.enabled ? "Disable" : "Enable"} ${target.name}?`}
          message={
            <div className={ui.stack}>
              <span>User ID: {target.id}</span>
              {target.enabled
                ? "This blocks access, cancels queued and paused runs, requests cancellation of running jobs and expires pending approvals."
                : "This restores access and allows scheduled jobs to run again. Cancelled executions will not restart."}
            </div>
          }
          confirmLabel={target.enabled ? "Disable user" : "Enable user"}
          busy={change.isPending}
          error={change.error}
          onCancel={() => setTarget(undefined)}
          onConfirm={() => change.mutate(target, { onSuccess: () => setTarget(undefined) })}
        />
      )}
    </>
  );
}

function AuditHistory() {
  const ui = useUiStyles();
  const compact = useMedia("(max-width: 48rem)");
  const audit = usePage(["admin", "audit"], api.admin.audit);
  return (
    <Grid
      key={compact ? "compact" : "full"}
      label="Audit history"
      empty="No administrative or resource events have been recorded yet."
      page={audit}
      actions={
        <Button
          icon={<ArrowSyncRegular />}
          disabled={audit.query.isFetching}
          onClick={() => audit.query.refetch()}
        >
          Refresh
        </Button>
      }
      columns={[
        {
          key: "time",
          label: "Recorded",
          hidden: compact,
          value: (row) => row.createdAt,
          render: (row) => <Time value={row.createdAt} />,
        },
        {
          key: "actor",
          label: "Actor",
          value: (row) => row.actor,
          render: (row) => (
            <div>
              {row.actor}
              {compact && (
                <div>
                  <Caption1 className={ui.muted}>
                    <Time value={row.createdAt} />
                  </Caption1>
                </div>
              )}
            </div>
          ),
        },
        { key: "action", label: "Action", value: (row) => row.action },
        { key: "resource", label: "Resource ID", value: (row) => row.resourceId, hidden: compact },
        {
          key: "details",
          label: "Details",
          interactive: true,
          render: (row) =>
            Object.keys(row.details).length ? (
              <details>
                <summary>View details</summary>
                <pre className={ui.code}>{JSON.stringify(row.details, null, 2)}</pre>
              </details>
            ) : (
              "—"
            ),
        },
        { key: "id", label: "Event ID", value: (row) => row.id, hidden: true },
      ]}
    />
  );
}

const sections = [
  {
    id: "users",
    label: "Users",
    description: "Access is managed here. Names and roles come from Authentik.",
    content: Users,
  },
  {
    id: "platform",
    label: "Platform settings",
    description: "Set execution limits, retention and the default model for this installation.",
    content: PlatformSettings,
  },
  {
    id: "audit",
    label: "Audit history",
    description: "Review changes across the platform. Filter by actor or action.",
    content: AuditHistory,
  },
];

export default function Admin() {
  const ui = useUiStyles();
  const prefix = useId();
  const [section, setSection] = useState(sections[0]);
  const Content = section.content;
  return (
    <Page title="Administration" description={section.description}>
      <TabList
        className={ui.row}
        aria-label="Administration"
        selectedValue={section.id}
        onTabSelect={(_, { value }) => setSection(sections.find((item) => item.id === value) ?? section)}
      >
        {sections.map(({ id, label }) => (
          <Tab key={id} value={id} id={`${prefix}-${id}`} aria-controls={`${prefix}-panel`}>
            {label}
          </Tab>
        ))}
      </TabList>
      <div role="tabpanel" id={`${prefix}-panel`} aria-labelledby={`${prefix}-${section.id}`}>
        <Content />
      </div>
    </Page>
  );
}
