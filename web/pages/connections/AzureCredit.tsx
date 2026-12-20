import {
  Body1Strong,
  Button,
  Caption1,
  makeStyles,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { ArrowSyncRegular, ErrorCircleRegular } from "@fluentui/react-icons";
import { z } from "zod";
import type { AzureCredit } from "../../../shared/index.js";
import { api } from "../../api";
import { useResource, useSession } from "../../hooks";
import { ErrorState, Time, useUiStyles } from "../../surfaces";

const usd = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" });
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const estimate = z.object({
  monthlyUsd: z.number().positive(),
  usedUsd: z.number().nonnegative(),
  remainingUsd: z.number().nonnegative(),
  checkedAt: z.iso.datetime({ offset: true }),
}) satisfies z.ZodType<AzureCredit>;

async function loadCredit(signal: AbortSignal) {
  const credit = estimate.safeParse(await api.azureCredit(signal));
  if (!credit.success) throw new Error("Azure did not return a valid monthly credit estimate.");
  return credit.data;
}

const useStyles = makeStyles({
  details: {
    display: "grid",
    gap: tokens.spacingVerticalS,
    width: "min(21rem, calc(100vw - 2rem))",
    overflowWrap: "anywhere",
  },
  amounts: {
    display: "grid",
    gridTemplateColumns: "1fr auto",
    gap: tokens.spacingHorizontalS,
    margin: 0,
    "& dd": { margin: 0, fontVariantNumeric: "tabular-nums", textAlign: "end" },
  },
});

function UsageRing({ fraction }: { fraction: number }) {
  return (
    <svg aria-hidden width="20" height="20" viewBox="0 0 20 20" fill="none" strokeWidth="3">
      <circle cx="10" cy="10" r="8" stroke={tokens.colorNeutralStroke2} />
      <circle
        cx="10"
        cy="10"
        r="8"
        pathLength="100"
        strokeDasharray={`${Math.min(1, fraction) * 100} 100`}
        stroke={fraction >= 1 ? tokens.colorStatusDangerForeground1 : tokens.colorBrandForeground1}
        transform="rotate(-90 10 10)"
      />
    </svg>
  );
}

export function AzureCreditIndicator({ compact = false }: { compact?: boolean }) {
  const styles = useStyles();
  const ui = useUiStyles();
  const { user, canViewAzureCredit } = useSession();
  const query = useResource(["azureCredit", user.id], loadCredit, {
    enabled: canViewAzureCredit === true,
  });
  if (!canViewAzureCredit) return null;
  const credit = query.isSuccess ? query.data : undefined;
  const label = credit
    ? `Azure credit · ${usd.format(credit.remainingUsd)} remaining`
    : query.isPending
      ? "Loading Azure credit…"
      : "Azure credit unavailable";
  const icon = credit ? (
    <UsageRing fraction={credit.usedUsd / credit.monthlyUsd} />
  ) : query.isPending ? (
    <Spinner size="tiny" />
  ) : (
    <ErrorCircleRegular />
  );
  return (
    <Popover positioning="below-end" withArrow>
      <PopoverTrigger disableButtonEnhancement>
        <Button type="button" appearance="subtle" size="small" icon={icon} aria-label={label} title={label}>
          {!compact && label}
        </Button>
      </PopoverTrigger>
      <PopoverSurface aria-label="Azure credit estimate" className={styles.details}>
        <Body1Strong>Azure credit estimate · USD</Body1Strong>
        {query.isPending && <Spinner size="tiny" label={label} />}
        {credit && (
          <>
            <Caption1 className={ui.muted}>
              Subscription-wide costs this billing month. Reported usage can be delayed.
            </Caption1>
            <dl className={styles.amounts}>
              <dt>Monthly credit</dt>
              <dd>{usd.format(credit.monthlyUsd)}</dd>
              <dt>Used ({percent.format(credit.usedUsd / credit.monthlyUsd)})</dt>
              <dd>{usd.format(credit.usedUsd)}</dd>
              <dt>Remaining</dt>
              <dd>{usd.format(credit.remainingUsd)}</dd>
            </dl>
            <div className={ui.row}>
              <Caption1>
                Checked <Time value={credit.checkedAt} />
              </Caption1>
              <Button
                type="button"
                size="small"
                appearance="subtle"
                icon={<ArrowSyncRegular />}
                disabled={query.isFetching}
                onClick={() => query.refetch()}
              >
                Refresh
              </Button>
            </div>
          </>
        )}
        {query.error && <ErrorState error={query.error} onRetry={() => query.refetch()} />}
      </PopoverSurface>
    </Popover>
  );
}
