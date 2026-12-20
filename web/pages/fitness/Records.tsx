import {
  Body1Strong,
  Button,
  Caption1,
  Input,
  MessageBar,
  MessageBarBody,
  Select,
  Subtitle1,
} from "@fluentui/react-components";
import { ArrowSyncRegular } from "@fluentui/react-icons";
import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { type Connection, id, type SyncRecord } from "../../../shared/index.js";
import { api } from "../../api";
import { useAction, usePage } from "../../hooks";
import { Form, FormDialog, FormField, Grid, StatusBadge, Time, useUiStyles } from "../../ui";

const statuses = [
  "needs_reconciliation",
  "needs_file",
  "needs_metadata",
  "needs_authorization",
  "failed",
  "import_failed",
  "upload_rejected",
  "migrated",
  "verify_activity",
  "discovered",
  "converting",
  "uploading",
  "awaiting_import",
  "imported",
  "updating_metadata",
  "refreshing_metadata",
  "completed",
];

const reconciliation = z.object({ activityId: z.string().trim().toLowerCase().pipe(id) });

function Reconcile({
  record,
  accounts,
  onClose,
  onSaved,
}: {
  record: SyncRecord;
  accounts: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const ui = useUiStyles();
  const form = useForm({ resolver: zodResolver(reconciliation) });
  const link = useAction(
    (activityId: string) => api.fitness.reconcile(record.id, activityId),
    ["fitness", "dashboard"],
  );
  return (
    <FormDialog title="Reconcile activity" open busy={link.isPending} onClose={onClose}>
      {link.data ? (
        <div className={ui.stack}>
          <MessageBar intent="success">
            <MessageBarBody>
              Verified the link for Strava activity {link.data.stravaId}.{" "}
              {link.data.status === "migrated"
                ? "This history entry remains migrated."
                : "Run sync to finish metadata verification."}
            </MessageBarBody>
          </MessageBar>
          <div className={ui.actions}>
            <Button onClick={onClose}>Done</Button>
          </div>
        </div>
      ) : (
        <Form
          busy={link.isPending}
          error={link.error}
          onCancel={onClose}
          submitLabel="Verify and link"
          onSubmit={form.handleSubmit(({ activityId }) => link.mutate(activityId, { onSuccess: onSaved }))}
        >
          <Body1Strong>{accounts}</Body1Strong>
          <span>
            {record.title} · Strava ID {record.stravaId}
          </span>
          {record.activityId && <span>Saved Endurain ID: {record.activityId}</span>}
          {record.jobId && <span>Ingestion job: {record.jobId}</span>}
          <MessageBar>
            <MessageBarBody>
              Endurain must identify this exact Strava activity by native ID or, if absent, a source link in
              private notes. A similar title or date is never enough. Linking does not upload another file.
            </MessageBarBody>
          </MessageBar>
          <FormField
            required
            label="Endurain activity UUID"
            error={form.formState.errors.activityId?.message}
            hint="Use the activity ID, not the upload job ID."
          >
            <Input {...form.register("activityId")} />
          </FormField>
        </Form>
      )}
    </FormDialog>
  );
}

export function Records({ connections, onSaved }: { connections: Connection[]; onSaved: () => void }) {
  const ui = useUiStyles();
  const [record, setRecord] = useState<SyncRecord>();
  const [status, setStatus] = useState("");
  const filters = { status: status || undefined };
  const page = usePage(
    ["fitness", "records", filters],
    (params, signal) => api.fitness.records({ ...params, ...filters }, signal),
    { refetchInterval: 10000 },
  );
  const names = new Map(connections.map((connection) => [connection.id, connection.name]));
  const pair = (item: SyncRecord) =>
    `${names.get(item.sourceId) ?? item.sourceId} → ${names.get(item.destinationId) ?? item.destinationId}`;
  return (
    <>
      <div className={ui.row}>
        <Subtitle1 as="h2">Sync records</Subtitle1>
        <span className={ui.muted}>
          All accounts · Upload acceptance is not completion. Only verified imports are completed.
        </span>
      </div>
      <Grid
        label="Sync records"
        page={page}
        empty={
          status ? "No records with this status." : "No sync records yet. Import state.json or run a sync."
        }
        actions={
          <>
            <Select
              aria-label="Record status"
              value={status}
              onChange={(_, data) => {
                setStatus(data.value);
                page.setParams((p) => ({ ...p, offset: 0 }));
              }}
            >
              <option value="">All statuses</option>
              {statuses.map((value) => (
                <option key={value} value={value}>
                  {value[0].toUpperCase() + value.slice(1).replaceAll("_", " ")}
                </option>
              ))}
            </Select>
            <Button
              icon={<ArrowSyncRegular />}
              aria-label="Refresh records"
              disabled={page.query.isFetching}
              onClick={() => page.query.refetch()}
            />
          </>
        }
        columns={[
          {
            key: "title",
            label: "Activity",
            value: (row) => row.title,
            render: (row) => (
              <div>
                <Body1Strong>{row.title}</Body1Strong>
                <div>Strava {row.stravaId}</div>
              </div>
            ),
          },
          { key: "accounts", label: "Accounts", value: pair },
          {
            key: "status",
            label: "Status",
            value: (row) => row.status,
            render: (row) => (
              <div>
                <StatusBadge status={row.status} />
                {row.error && (
                  <div>
                    <Caption1>{row.error}</Caption1>
                  </div>
                )}
              </div>
            ),
          },
          { key: "activityId", label: "Endurain ID", value: (row) => row.activityId },
          { key: "jobId", label: "Import job", value: (row) => row.jobId, hidden: true },
          { key: "attempts", label: "Attempts", value: (row) => row.attempts, hidden: true },
          {
            key: "updated",
            label: "Updated",
            value: (row) => row.updatedAt,
            render: (row) => <Time value={row.updatedAt} />,
          },
          {
            key: "action",
            label: "Recovery",
            interactive: true,
            render: (row) =>
              row.status !== "completed" && (
                <Button size="small" onClick={() => setRecord(row)}>
                  Reconcile
                </Button>
              ),
          },
        ]}
      />
      {record && (
        <Reconcile
          record={record}
          accounts={pair(record)}
          onSaved={onSaved}
          onClose={() => setRecord(undefined)}
        />
      )}
    </>
  );
}
