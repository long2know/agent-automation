import {
  Button,
  Caption1,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
} from "@fluentui/react-components";
import {
  ArrowDownloadRegular,
  BeakerRegular,
  CopyRegular,
  DeleteRegular,
  EditRegular,
  HistoryRegular,
  MoreHorizontalRegular,
  PauseRegular,
  PlayRegular,
  SendRegular,
  StopRegular,
} from "@fluentui/react-icons";
import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import type { Automation } from "../../../shared/index.js";
import { api } from "../../api";
import { useAction, useResource } from "../../hooks";
import { ConfirmDialog, ErrorState, StatusBadge, useUiStyles } from "../../ui";
import { configuration } from "./definitions";
import { useEditorStyles } from "./Fields";

function exportConfiguration(job: Automation) {
  const contents = JSON.stringify(configuration(job), null, 2);
  const url = URL.createObjectURL(new Blob([contents], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `automation-${job.id}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type Change = { action: "Pause" | "Resume" | "Delete" } | { action: "Cancel run"; executionId: string };
const consequences = {
  Pause: "Future automatic triggers will stop. Active runs will continue, and manual runs remain available.",
  Resume: "Automatic triggers will resume using the saved schedule and missed-run policy.",
  Delete: "This cannot be undone. Finish any active execution and remove dependent triggers first.",
  "Cancel run": "Request cancellation of this execution. Actions already completed cannot be undone.",
};

export function Actions({
  job,
  editor,
  disabled,
}: {
  job: Automation;
  editor?: boolean;
  disabled?: boolean;
}) {
  const ui = useUiStyles();
  const styles = useEditorStyles();
  const navigate = useNavigate();
  const [, setParams] = useSearchParams();
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<Change>();
  const history = `/history?automationId=${job.id}`;
  // The automation's lastStatus is terminal only; the newest execution can still be active.
  const latest = useResource(
    ["executions", "latest", job.id],
    async (signal) =>
      (await api.executions.list({ automationId: job.id, limit: 1 }, signal)).items[0] ?? null,
    { enabled: !!editor || open, refetchInterval: 5000 },
  );
  const active = latest.data && !latest.data.finishedAt ? latest.data : undefined;
  const run = useAction(
    (mode: "run" | "dry" | "webhook") =>
      mode === "webhook" ? api.automations.webhook(job.id) : api.automations.run(job.id, mode === "dry"),
    ["executions", "dashboard", "automations"],
    "Run queued",
  );
  const change = useAction(
    async (command: Change) => {
      if (command.action === "Cancel run") return api.executions.cancel(command.executionId);
      if (command.action === "Delete") return api.automations.remove(job.id);
      if (command.action === "Pause") {
        await api.automations.pause(job.id);
        return;
      }
      const current = await api.automations.get(job.id);
      if (job.updatedAt !== current.updatedAt)
        throw new Error("This automation changed. Refresh and try again.");
      await api.automations.update(job.id, {
        ...configuration(current),
        enabled: command.action === "Resume",
      });
    },
    ["automations", "dashboard", "executions", "approvals", "search"],
    confirm?.action === "Cancel run"
      ? "Cancellation requested"
      : confirm?.action === "Delete"
        ? "Automation deleted"
        : "Automation updated",
  );

  function launch(mode: "run" | "dry" | "webhook") {
    run.mutate(mode, { onSuccess: (execution) => navigate(`/history/${execution.id}`) });
  }

  const busy = run.isPending || change.isPending || disabled;
  const blocked = busy || !!active;
  const requestCancel = () => {
    if (active) setConfirm({ action: "Cancel run", executionId: active.id });
  };
  const close = () => {
    change.reset();
    setConfirm(undefined);
  };
  return (
    <div className={styles.compact}>
      {editor ? (
        <>
          <div className={ui.row}>
            {active ? (
              <>
                <StatusBadge status={active.status} />
                <Button
                  type="button"
                  disabled={change.isPending}
                  icon={<StopRegular />}
                  onClick={requestCancel}
                >
                  Cancel run
                </Button>
              </>
            ) : (
              <>
                <Button type="button" disabled={blocked} icon={<PlayRegular />} onClick={() => launch("run")}>
                  Run now
                </Button>
                <Button
                  type="button"
                  disabled={blocked}
                  icon={<BeakerRegular />}
                  onClick={() => launch("dry")}
                >
                  Dry run
                </Button>
                {job.trigger.type === "webhook" && job.enabled && (
                  <Button
                    type="button"
                    disabled={blocked}
                    icon={<SendRegular />}
                    onClick={() => launch("webhook")}
                  >
                    Trigger webhook
                  </Button>
                )}
              </>
            )}
            {latest.data && (
              <Link to={`/history/${latest.data.id}`}>
                {active ? "Current execution" : "Latest execution"}
              </Link>
            )}
            <Link to={history}>View history</Link>
          </div>
          <Caption1 className={ui.muted}>
            {disabled
              ? "Save changes before running."
              : "Dry runs allow reads and previews, but skip agents, writes, notifications, approvals, checks and delays."}
          </Caption1>
        </>
      ) : (
        <Menu open={open} onOpenChange={(_, data) => setOpen(data.open)}>
          <MenuTrigger disableButtonEnhancement>
            <Button
              appearance="subtle"
              icon={<MoreHorizontalRegular />}
              disabled={busy}
              aria-label={`Actions for ${job.name}`}
            />
          </MenuTrigger>
          <MenuPopover>
            <MenuList>
              <MenuItem icon={<EditRegular />} onClick={() => setParams({ id: job.id })}>
                Edit
              </MenuItem>
              <MenuItem icon={<PlayRegular />} disabled={blocked} onClick={() => launch("run")}>
                Run now
              </MenuItem>
              <MenuItem icon={<BeakerRegular />} disabled={blocked} onClick={() => launch("dry")}>
                Dry run
              </MenuItem>
              <MenuItem icon={<StopRegular />} disabled={!active} onClick={requestCancel}>
                Cancel run
              </MenuItem>
              <MenuItem icon={<HistoryRegular />} onClick={() => navigate(history)}>
                View history
              </MenuItem>
              {latest.data && (
                <MenuItem onClick={() => navigate(`/history/${latest.data?.id}`)}>
                  {active ? "Current execution" : "Latest execution"}
                </MenuItem>
              )}
              <MenuDivider />
              <MenuItem
                icon={job.enabled ? <PauseRegular /> : <PlayRegular />}
                onClick={() => setConfirm({ action: job.enabled ? "Pause" : "Resume" })}
              >
                {job.enabled ? "Pause" : "Resume"}
              </MenuItem>
              <MenuItem icon={<CopyRegular />} onClick={() => setParams({ copy: job.id })}>
                Duplicate
              </MenuItem>
              <MenuItem icon={<ArrowDownloadRegular />} onClick={() => exportConfiguration(job)}>
                Export configuration
              </MenuItem>
              <MenuItem icon={<DeleteRegular />} onClick={() => setConfirm({ action: "Delete" })}>
                Delete
              </MenuItem>
            </MenuList>
          </MenuPopover>
        </Menu>
      )}
      {latest.error && <ErrorState error={latest.error} onRetry={() => latest.refetch()} />}
      {run.error && <ErrorState error={run.error} />}
      {confirm && (
        <ConfirmDialog
          open
          title={`${confirm.action}: ${job.name}?`}
          confirmLabel={confirm.action}
          message={consequences[confirm.action]}
          error={change.error}
          busy={change.isPending}
          onCancel={close}
          onConfirm={() => change.mutate(confirm, { onSuccess: close })}
        />
      )}
    </div>
  );
}
