import { Caption1, makeStyles, mergeClasses, Subtitle1, tokens } from "@fluentui/react-components";
import {
  ArrowSyncRegular,
  BrainCircuitRegular,
  CheckmarkCircleRegular,
  DismissCircleRegular,
  FlowRegular,
  type FluentIcon,
  MoneyRegular,
  PlayCircleRegular,
  PlugDisconnectedRegular,
  TaskListSquareLtrRegular,
} from "@fluentui/react-icons";
import { Link } from "react-router-dom";
import type { Dashboard } from "../../../shared/index.js";
import { Panel } from "../../ui";

const useStyles = makeStyles({
  metrics: {
    display: "grid",
    gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
    gap: tokens.spacingHorizontalM,
    "@media (max-width: 40rem)": {
      gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
      gap: tokens.spacingHorizontalS,
      "& > :last-child": { gridColumn: "1 / -1" },
    },
  },
  tile: { padding: 0 },
  link: {
    display: "grid",
    gridTemplateColumns: "auto minmax(0, 1fr)",
    columnGap: tokens.spacingHorizontalM,
    alignContent: "center",
    height: "100%",
    padding: tokens.spacingHorizontalM,
    textDecorationLine: "none",
    color: tokens.colorNeutralForeground1,
    overflowWrap: "anywhere",
    ":hover": { backgroundColor: tokens.colorNeutralBackground1Hover },
    ":focus-visible": { outlineOffset: "-3px" },
    "@media (max-width: 40rem)": {
      padding: tokens.spacingHorizontalS,
      columnGap: tokens.spacingHorizontalXS,
    },
  },
  icon: {
    gridRow: "span 2",
    display: "grid",
    placeItems: "center",
    alignSelf: "center",
    width: "2.5rem",
    height: "2.5rem",
    borderRadius: tokens.borderRadiusLarge,
    color: tokens.colorBrandForeground1,
    backgroundColor: tokens.colorBrandBackground2,
    fontSize: tokens.fontSizeBase600,
    "@media (max-width: 40rem)": { width: "1.75rem", height: "1.75rem", fontSize: tokens.fontSizeBase400 },
  },
  success: {
    color: tokens.colorStatusSuccessForeground1,
    backgroundColor: tokens.colorStatusSuccessBackground1,
  },
  warning: {
    color: tokens.colorStatusWarningForeground1,
    backgroundColor: tokens.colorStatusWarningBackground1,
  },
  danger: {
    color: tokens.colorStatusDangerForeground1,
    backgroundColor: tokens.colorStatusDangerBackground1,
  },
  label: { color: tokens.colorNeutralForeground2 },
  value: { fontVariantNumeric: "tabular-nums" },
});

const cost = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 10 });

export function measurement(value: number | null, isCost = false) {
  if (value == null) return "Unknown";
  return isCost ? cost.format(value) : value.toLocaleString();
}

type Metric = {
  label: string;
  value: number | null;
  icon: FluentIcon;
  to: string;
  tone?: string;
  isCost?: boolean;
};

export function Metrics({ data }: { data: Dashboard }) {
  const styles = useStyles();
  const items: Metric[] = [
    { label: "Active automations", value: data.active, icon: FlowRegular, to: "/automations" },
    { label: "Running jobs", value: data.running, icon: PlayCircleRegular, to: "/history?status=running" },
    {
      label: "Pending approvals",
      value: data.pending,
      icon: TaskListSquareLtrRegular,
      to: "/approvals",
      tone: styles.warning,
    },
    {
      label: "Succeeded today",
      value: data.succeeded,
      icon: CheckmarkCircleRegular,
      to: "/history?status=succeeded",
      tone: styles.success,
    },
    {
      label: "Failed today",
      value: data.failed,
      icon: DismissCircleRegular,
      to: "/history?status=failed",
      tone: styles.danger,
    },
    {
      label: "Connections needing attention",
      value: data.attention,
      icon: PlugDisconnectedRegular,
      to: "/connections",
      tone: styles.warning,
    },
    { label: "Synchronized records", value: data.synchronized, icon: ArrowSyncRegular, to: "/fitness" },
    { label: "AI tokens today", value: data.tokens, icon: BrainCircuitRegular, to: "/models" },
    { label: "Estimated AI cost today", value: data.cost, icon: MoneyRegular, to: "/models", isCost: true },
  ];
  return (
    <div className={styles.metrics}>
      {items.map(({ label, value, icon: Icon, to, tone, isCost }) => (
        <Panel key={label} className={styles.tile}>
          <Link className={styles.link} to={to}>
            <span className={mergeClasses(styles.icon, !!value && tone)}>
              <Icon aria-hidden />
            </span>
            <Caption1 className={styles.label}>{label}</Caption1>
            <Subtitle1 className={styles.value}>{measurement(value, isCost)}</Subtitle1>
          </Link>
        </Panel>
      ))}
    </div>
  );
}
