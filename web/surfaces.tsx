import {
  Badge,
  type BadgeProps,
  Body1,
  Button,
  Card,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  makeStyles,
  mergeClasses,
  Spinner,
  Subtitle1,
  Title1,
  tokens,
} from "@fluentui/react-components";
import { ArrowSyncRegular, MailInboxRegular } from "@fluentui/react-icons";
import type { UseQueryResult } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";
import { ApiFailure } from "./api";
import { useSession } from "./session";

const row = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: tokens.spacingHorizontalS,
  minWidth: 0,
} as const;

export const useUiStyles = makeStyles({
  stack: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalL,
    minWidth: 0,
  },
  row,
  actions: { ...row, justifyContent: "flex-end" },
  columns: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 18rem), 1fr))",
    gap: tokens.spacingHorizontalL,
    minWidth: 0,
  },
  muted: { color: tokens.colorNeutralForeground2 },
  code: {
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    overflow: "auto",
    backgroundColor: tokens.colorNeutralBackground3,
    borderRadius: tokens.borderRadiusMedium,
    padding: tokens.spacingHorizontalM,
    margin: 0,
  },
  fullWidth: { width: "100%", minWidth: 0 },
});

const useStyles = makeStyles({
  heading: {
    ...row,
    justifyContent: "space-between",
    gap: tokens.spacingHorizontalM,
  },
  title: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalXXS,
    overflowWrap: "anywhere",
    minWidth: 0,
    "& > h1, & > h2": { margin: 0 },
  },
  card: {
    backgroundColor: tokens.colorNeutralBackground1,
    borderRadius: tokens.borderRadiusXLarge,
    padding: tokens.spacingHorizontalL,
    minWidth: 0,
    gap: tokens.spacingVerticalM,
    boxShadow: tokens.shadow2,
  },
  state: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    textAlign: "center",
    gap: tokens.spacingVerticalS,
    padding: tokens.spacingVerticalXXL,
    overflowWrap: "anywhere",
  },
  illustration: { fontSize: tokens.fontSizeHero800, color: tokens.colorBrandForeground1 },
});

type SurfaceProps = {
  title?: string;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
};

function Heading({ title, description, actions, page }: SurfaceProps & { page?: boolean }) {
  const ui = useUiStyles();
  const styles = useStyles();
  return (
    <div className={styles.heading}>
      <div className={styles.title}>
        {title && (page ? <Title1 as="h1">{title}</Title1> : <Subtitle1 as="h2">{title}</Subtitle1>)}
        {description && <div className={ui.muted}>{description}</div>}
      </div>
      {actions && <div className={ui.actions}>{actions}</div>}
    </div>
  );
}

export function Page({ children, className, ...heading }: SurfaceProps & { title: string }) {
  const ui = useUiStyles();
  return (
    <div className={mergeClasses(ui.stack, className)}>
      <Heading page {...heading} />
      {children}
    </div>
  );
}

export function Panel({ children, className, ...heading }: SurfaceProps) {
  const styles = useStyles();
  return (
    <Card className={mergeClasses(styles.card, className)}>
      {(heading.title || heading.description || heading.actions) && <Heading {...heading} />}
      {children}
    </Card>
  );
}

export function EmptyState({ title, description, actions }: SurfaceProps & { title: string }) {
  const styles = useStyles();
  const ui = useUiStyles();
  return (
    <div className={styles.state}>
      <MailInboxRegular className={styles.illustration} aria-hidden />
      <Subtitle1>{title}</Subtitle1>
      {description && <Body1 className={ui.muted}>{description}</Body1>}
      {actions}
    </div>
  );
}

export function Loading({ label = "Loading…" }: { label?: string }) {
  const styles = useStyles();
  return <Spinner className={styles.state} label={label} size="small" />;
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <MessageBar intent="error">
      <MessageBarBody>
        {error instanceof Error ? error.message : "Something went wrong. Please try again."}
        {error instanceof ApiFailure && error.requestId && ` Request ID: ${error.requestId}`}
      </MessageBarBody>
      {onRetry && (
        <MessageBarActions>
          <Button appearance="transparent" icon={<ArrowSyncRegular />} onClick={onRetry}>
            Retry
          </Button>
        </MessageBarActions>
      )}
    </MessageBar>
  );
}

export function QueryState<T>({
  query,
  children,
}: {
  query: UseQueryResult<T>;
  children: (data: T) => ReactNode;
}) {
  if (query.isPending) return <Loading />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => query.refetch()} />;
  return children(query.data);
}

function badgeColor(status: string): BadgeProps["color"] {
  if (
    [
      "approved",
      "connected",
      "enabled",
      "healthy",
      "sent",
      "succeeded",
      "success",
      "completed",
      "synced",
    ].includes(status)
  )
    return "success";
  if (
    ["error", "failed", "unhealthy", "rejected", "denied", "import_failed", "upload_rejected"].includes(
      status,
    )
  )
    return "danger";
  if (
    [
      "approval",
      "pending",
      "waiting",
      "authorization",
      "unverified",
      "expired",
      "ambiguous",
      "partial",
      "needs_reconciliation",
      "needs_file",
      "needs_authorization",
      "needs_metadata",
      "disconnecting",
    ].includes(status)
  )
    return "warning";
  if (["queued", "running", "active", "processing"].includes(status)) return "brand";
  return "informative";
}

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  return (
    <Badge appearance="tint" color={badgeColor(status.toLowerCase())}>
      {label ?? status.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase())}
    </Badge>
  );
}

export function Time({ value, dateOnly }: { value?: string | null; dateOnly?: boolean }) {
  const { timezone } = useSession().user.settings;
  const format = useMemo(
    () =>
      new Intl.DateTimeFormat(undefined, {
        timeZone: timezone,
        dateStyle: "medium",
        timeStyle: dateOnly ? undefined : "short",
      }),
    [timezone, dateOnly],
  );
  if (!value || Number.isNaN(Date.parse(value))) return <>—</>;
  return (
    <time dateTime={value} title={timezone}>
      {format.format(new Date(value))}
    </time>
  );
}
