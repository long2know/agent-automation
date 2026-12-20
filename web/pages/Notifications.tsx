import { Button, Caption1, makeStyles, tokens } from "@fluentui/react-components";
import { ArrowSyncRegular, MailReadRegular } from "@fluentui/react-icons";
import { Link } from "react-router-dom";
import type { Notification } from "../../shared/index.js";
import { api } from "../api";
import { useAction, usePage } from "../hooks";
import { useMedia } from "../media";
import { ErrorState, Grid, Page, StatusBadge, Time, useUiStyles } from "../ui";

const useStyles = makeStyles({
  cell: { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: tokens.spacingVerticalXS },
  message: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
  summary: { cursor: "pointer", color: tokens.colorBrandForegroundLink },
  preview: { "details[open] &": { display: "none" } },
  collapse: { "details:not([open]) &": { display: "none" } },
  failure: { color: tokens.colorStatusDangerForeground1 },
});

function Message({ item, compact }: { item: Notification; compact: boolean }) {
  const styles = useStyles();
  const preview = item.message.split("\n", 1)[0].slice(0, 100).toWellFormed();
  return (
    <div className={styles.cell}>
      <StatusBadge status={item.read ? "read" : "active"} label={item.read ? "Read" : "Unread"} />
      {compact && (
        <Caption1>
          <Time value={item.createdAt} />
        </Caption1>
      )}
      <div className={styles.message}>
        {preview === item.message ? (
          item.message
        ) : (
          <details>
            <summary className={styles.summary}>
              <span className={styles.preview}>{preview}…</span>
              <span className={styles.collapse}>Collapse message</span>
            </summary>
            {item.message}
          </details>
        )}
      </div>
      {compact && <Delivery item={item} />}
    </div>
  );
}

function Delivery({ item }: { item: Notification }) {
  const styles = useStyles();
  return (
    <div className={styles.cell}>
      <StatusBadge
        status={item.status}
        label={item.status === "pending" && item.error ? "Retry pending" : undefined}
      />
      <Caption1>
        {item.channelId ? (
          <Link to={`/connections?id=${item.channelId}`}>Webhook</Link>
        ) : item.status === "failed" ? (
          "No linked channel"
        ) : (
          "In-app"
        )}
        {" · "}
        {item.attempts} {item.attempts === 1 ? "attempt" : "attempts"}
      </Caption1>
      {item.error && <Caption1 className={styles.failure}>{item.error}</Caption1>}
    </div>
  );
}

export default function Notifications() {
  const ui = useUiStyles();
  const compact = useMedia("(max-width: 44rem)");
  const inbox = usePage(["notifications"], api.notifications.list, { refetchInterval: 15_000 });
  const read = useAction((id: string) => api.notifications.read(id), ["notifications"], "Marked as read");

  return (
    <Page
      title="Notifications"
      description={
        <>
          Inbox and delivery history. Set notification policies in <Link to="/automations">Automations</Link>{" "}
          and configure <Link to="/settings">quiet hours</Link> in Settings.
        </>
      }
      actions={
        <Button
          icon={<ArrowSyncRegular />}
          disabled={inbox.query.isFetching}
          onClick={() => inbox.query.refetch()}
        >
          Refresh
        </Button>
      }
    >
      {read.error && <ErrorState error={read.error} />}
      <Grid
        key={compact ? "compact" : "full"}
        label="Notifications"
        page={inbox}
        empty="No notifications yet. Messages and webhook deliveries will appear here."
        columns={[
          {
            key: "message",
            label: "Message",
            value: (row) => row.message,
            interactive: true,
            render: (row) => <Message item={row} compact={compact} />,
          },
          {
            key: "created",
            label: "Created",
            hidden: compact,
            value: (row) => row.createdAt,
            render: (row) => <Time value={row.createdAt} />,
          },
          {
            key: "delivery",
            label: "Delivery",
            hidden: compact,
            value: (row) => row.status,
            interactive: true,
            render: (row) => <Delivery item={row} />,
          },
          {
            key: "actions",
            label: "Actions",
            interactive: true,
            render: (row) => (
              <div className={ui.row}>
                {!row.read && (
                  <Button
                    icon={<MailReadRegular />}
                    disabled={read.isPending}
                    onClick={() => read.mutate(row.id)}
                  >
                    Mark as read
                  </Button>
                )}
                {row.executionId && <Link to={`/history/${row.executionId}`}>View execution</Link>}
                {row.read && !row.executionId && "—"}
              </div>
            ),
          },
          { key: "read", label: "Read", value: (row) => row.read, hidden: true },
          { key: "attempts", label: "Attempts", value: (row) => row.attempts, hidden: true },
          { key: "channel", label: "Channel ID", value: (row) => row.channelId, hidden: true },
        ]}
      />
    </Page>
  );
}
