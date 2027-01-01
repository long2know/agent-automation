import { Button, Caption1, MessageBar, MessageBarBody, Select } from "@fluentui/react-components";
import { ArrowUploadRegular, DocumentArrowUpRegular } from "@fluentui/react-icons";
import { useReducer, useState } from "react";
import { Link } from "react-router-dom";
import type { Connection } from "../../shared/index.js";
import { allPages, api } from "../api";
import { useResource, useSession } from "../hooks";
import { EmptyState, FormField, Page, Panel, QueryState, StatusBadge, Time, useUiStyles } from "../ui";
import { accountLabel, available, selectable } from "./fitness/accounts";
import { Records } from "./fitness/Records";
import { Sync } from "./fitness/Sync";
import { MigrateHistory, UploadOriginal } from "./fitness/Uploads";

function AccountPicker({
  label,
  choices,
  selected,
  onChange,
}: {
  label: string;
  choices: Connection[];
  selected?: Connection;
  onChange: (id: string) => void;
}) {
  const ui = useUiStyles();
  return (
    <FormField
      label={label}
      required
      hint={
        selected && (
          <div className={ui.row}>
            <StatusBadge status={selected.status} />
            {selected.config.accountId && <Caption1>Account {selected.config.accountId}</Caption1>}
            {selected.lastSuccess && (
              <Caption1>
                Last success: <Time value={selected.lastSuccess} />
              </Caption1>
            )}
            <Link to={`/connections?id=${selected.id}`}>Manage</Link>
          </div>
        )
      }
    >
      <Select
        value={selected?.id ?? ""}
        disabled={!choices.length}
        onChange={(_, data) => onChange(data.value)}
      >
        <option value="">{choices.length ? "Choose a connection" : "No connections yet"}</option>
        {choices.map((connection) => (
          <option key={connection.id} value={connection.id}>
            {accountLabel(connection)}
          </option>
        ))}
      </Select>
    </FormField>
  );
}

function Workspace({ connections }: { connections: Connection[] }) {
  const ui = useUiStyles();
  const { user, stravaEnabled, stravaWebEnabled } = useSession();
  const sources = connections.filter((c) => c.kind === "strava" && c.ownerId === user.id && selectable(c));
  const destinations = connections.filter((c) => c.kind === "endurain" && selectable(c));
  const [sourceId, setSourceId] = useState(sources.length === 1 ? sources[0].id : "");
  const [destinationId, setDestinationId] = useState(destinations.length === 1 ? destinations[0].id : "");
  const [dialog, setDialog] = useState<"upload" | "migration">();
  const [revision, changed] = useReducer((value: number) => value + 1, 0);
  const source = sources.find((c) => c.id === sourceId);
  const destination = destinations.find((c) => c.id === destinationId);
  const sourceReady = source && available(source, stravaEnabled, stravaWebEnabled);
  const pair =
    sourceReady && destination && available(destination, stravaEnabled, stravaWebEnabled)
      ? { source, destination }
      : undefined;
  const close = () => setDialog(undefined);
  return (
    <>
      <Panel
        title="Accounts"
        actions={
          <>
            <Button icon={<ArrowUploadRegular />} disabled={!sourceReady} onClick={() => setDialog("upload")}>
              Upload original
            </Button>
            <Button icon={<DocumentArrowUpRegular />} disabled={!pair} onClick={() => setDialog("migration")}>
              Import state.json
            </Button>
          </>
        }
      >
        <div className={ui.columns}>
          <AccountPicker label="Strava source" choices={sources} selected={source} onChange={setSourceId} />
          <AccountPicker
            label="Endurain destination"
            choices={destinations}
            selected={destination}
            onChange={setDestinationId}
          />
        </div>
        <div className={ui.muted}>
          Exports use your supplied metadata.{" "}
          {stravaWebEnabled && "Website sign-in downloads available originals during sync. "}
          {stravaEnabled && "OAuth discovers metadata only. "}
          New imports require an original file; metadata is never used to reconstruct one. If you synced
          before, import state.json first to avoid duplicates.
        </div>
        {((source && !sourceReady) ||
          (destination && !available(destination, stravaEnabled, stravaWebEnabled))) && (
          <MessageBar intent="warning">
            <MessageBarBody>
              A selected account needs attention.{" "}
              <Link to="/connections">Check authorization and account IDs</Link> or select another connection.
            </MessageBarBody>
          </MessageBar>
        )}
      </Panel>
      {pair ? (
        <Sync key={`${pair.source.id}:${pair.destination.id}`} {...pair} revision={revision} />
      ) : (
        <EmptyState
          title="Choose both accounts to sync"
          description="Select a Strava source and an Endurain destination. Import previous state.json history before the first sync to avoid duplicates."
        />
      )}
      <Records connections={connections} onSaved={changed} />
      {dialog === "upload" && sourceReady && (
        <UploadOriginal source={source} onClose={close} onSaved={changed} />
      )}
      {dialog === "migration" && pair && <MigrateHistory {...pair} onClose={close} onSaved={changed} />}
    </>
  );
}

export default function Fitness() {
  const { stravaEnabled, stravaWebEnabled } = useSession();
  const connections = useResource(["connections", "fitness"], async (signal) => {
    const byKind = (kind: "strava" | "endurain") =>
      allPages((params, signal) => api.connections.list({ ...params, kind }, signal), signal);
    const accounts = await Promise.all([byKind("strava"), byKind("endurain")]);
    return accounts.flat();
  });
  return (
    <Page
      title="Fitness"
      description="One-way synchronization from Strava to Endurain. Deletions are never propagated."
      actions={
        <>
          <Link to="/connections?new=strava">
            {stravaEnabled || stravaWebEnabled ? "Connect with Strava" : "Add Strava"}
          </Link>
          <Link to="/connections?new=endurain">Add Endurain</Link>
        </>
      }
    >
      <QueryState query={connections}>{(accounts) => <Workspace connections={accounts} />}</QueryState>
    </Page>
  );
}
