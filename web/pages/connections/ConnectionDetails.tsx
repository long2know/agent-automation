import {
  Badge,
  Button,
  MessageBar,
  MessageBarBody,
  makeStyles,
  Spinner,
  Text,
  tokens,
} from "@fluentui/react-components";
import {
  DeleteRegular,
  EditRegular,
  PlugConnectedRegular,
  PlugDisconnectedRegular,
} from "@fluentui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { Connection } from "../../../shared/index.js";
import { api } from "../../api";
import { useAction, useSession } from "../../hooks";
import { ConfirmDialog, EditorDrawer, ErrorState, Panel, StatusBadge, Time, useUiStyles } from "../../ui";
import { Authorization, type AuthorizationFlow } from "./Authorization";
import { AzureCreditIndicator } from "./AzureCredit";
import {
  azureModes,
  connectionPermissions,
  interactive,
  isProvider,
  methods,
  privatePath,
  services,
} from "./config";
import { McpTools, useToolSave } from "./McpTools";
import { ModelCatalog } from "./Models";
import { refreshConnections } from "./refresh";

const useStyles = makeStyles({
  summary: { overflowWrap: "anywhere" },
  facts: {
    margin: 0,
    display: "grid",
    gridTemplateColumns: "auto minmax(0, 1fr)",
    gap: tokens.spacingHorizontalS,
    "& dt": { color: tokens.colorNeutralForeground2 },
    "& dd": { margin: 0 },
    "@media (max-width: 440px)": { gridTemplateColumns: "1fr" },
  },
});

function Summary({ connection }: { connection: Connection }) {
  const styles = useStyles();
  const ui = useUiStyles();
  const { user } = useSession();
  const { ownerId, kind, status, config, lastSuccess, visibility, grants } = connection;
  return (
    <Panel className={styles.summary}>
      <div className={ui.row}>
        <Text weight="semibold">{services[kind]}</Text>
        <StatusBadge
          status={status}
          label={status === "authorization" ? "Authorization required" : undefined}
        />
        <Badge appearance="outline">{visibility === "system" ? "System-managed" : visibility}</Badge>
        {connection.managed && <Badge appearance="tint">Environment · Read-only</Badge>}
      </div>
      <dl className={styles.facts}>
        <dt>Owner</dt>
        <dd>{ownerId === user.id ? `${user.name} (you)` : ownerId}</dd>
        {visibility !== "private" && (
          <>
            <dt>Access</dt>
            <dd>
              {ownerId === user.id ? `${grants.length} explicit grants` : "Granted · Managed by the owner"}
            </dd>
          </>
        )}
        {config.endpoint && (
          <>
            <dt>{privatePath(kind) ? "Service origin" : "Service URL"}</dt>
            <dd>{config.endpoint}</dd>
          </>
        )}
        <dt>Authentication</dt>
        <dd>{config.auth ? methods[config.auth] : "Unknown"}</dd>
        {kind === "azure" && (
          <>
            <dt>API mode</dt>
            <dd>{azureModes[config.apiMode ?? "chat-completions"]}</dd>
            <dt>API version</dt>
            <dd>{config.apiVersion ?? "v1"}</dd>
          </>
        )}
        {config.defaultModel && (
          <>
            <dt>{kind === "ollama" ? "Local model" : "Default model"}</dt>
            <dd>{config.defaultModel}</dd>
          </>
        )}
        {kind === "ollama" && config.contextLength && (
          <>
            <dt>Context length</dt>
            <dd>{config.contextLength.toLocaleString()} tokens</dd>
          </>
        )}
        {config.memoryModel && (
          <>
            <dt>Memory model</dt>
            <dd>{config.memoryModel}</dd>
          </>
        )}
        {config.accountId && (
          <>
            <dt>Account ID</dt>
            <dd>{config.accountId}</dd>
          </>
        )}
        <dt>Last success</dt>
        <dd>{lastSuccess ? <Time value={lastSuccess} /> : "Never"}</dd>
        <dt>Updated</dt>
        <dd>
          <Time value={connection.updatedAt} />
        </dd>
      </dl>
      {kind === "azure" && <AzureCreditIndicator />}
    </Panel>
  );
}

function disconnectMessage(connection: Connection) {
  const { kind, config } = connection;
  return (
    <>
      Jobs and agents using this connection will lose access. Grants remain, but stored credentials
      {privatePath(kind) ? " and the encrypted service URL" : ""} will be removed.{" "}
      {kind === "copilot" && "Also revoke the app in GitHub settings if remote revocation is not configured."}
      {config.auth === "oauth" && "This also requests revocation from Strava."}
    </>
  );
}

interface Props {
  connection: Connection;
  flow: AuthorizationFlow;
  initialTestError?: unknown;
  clearInitialTestError: () => void;
  onClose: () => void;
  onEdit: () => void;
}

export function ConnectionDetails({
  connection,
  flow,
  initialTestError,
  clearInitialTestError,
  onClose,
  onEdit,
}: Props) {
  const ui = useUiStyles();
  const client = useQueryClient();
  const { user, stravaWebTestTimeoutSeconds } = useSession();
  const { id, kind, status, config } = connection;
  const { canManage, canEdit } = connectionPermissions(connection, user);
  const disconnected = status === "disconnected";
  const disconnecting = status === "disconnecting";
  const active = !disconnected && !disconnecting;
  const mustAuthorize = interactive(connection);
  const [confirm, setConfirm] = useState<"disconnect" | "delete">();
  const test = useAction(
    (connectionId: string) =>
      api.connections.test(
        connectionId,
        undefined,
        config.auth === "web" ? stravaWebTestTimeoutSeconds : undefined,
      ),
    ["connections", "dashboard"],
    "Connection test passed",
  );
  const saveTools = useToolSave(connection);
  const disconnect = useAction(
    async (connectionId: string) => {
      try {
        await api.connections.disconnect(connectionId);
      } finally {
        // Local access can be revoked even when the provider rejects remote revocation.
        await refreshConnections(client);
      }
    },
    [],
    "Connection disconnected",
  );
  const remove = useAction(api.connections.remove, [], "Connection deleted");
  const changing = test.isPending || disconnect.isPending || remove.isPending || saveTools.isPending;
  const busy = changing || flow.busy;

  function confirmAction() {
    if (confirm === "delete") {
      remove.mutate(id, {
        onSuccess: () => {
          onClose();
          void refreshConnections(client);
        },
      });
    } else {
      disconnect.mutate(id, { onSettled: () => setConfirm(undefined) });
    }
  }

  return (
    <EditorDrawer open title={connection.name} onClose={onClose} busy={changing}>
      <div className={ui.stack}>
        <Summary connection={connection} />
        {disconnecting && (
          <MessageBar intent="warning">
            <MessageBarBody>
              Disconnect in progress. If interrupted, the owner can retry after two minutes.
            </MessageBarBody>
          </MessageBar>
        )}
        {disconnected && (
          <MessageBar intent="warning">
            <MessageBarBody>The owner must reconnect before this connection can be used.</MessageBarBody>
          </MessageBar>
        )}
        {active && canManage && mustAuthorize && !changing && (
          <Authorization connection={connection} flow={flow} />
        )}
        <div className={ui.row}>
          {active && (
            <Button
              appearance={status === "unverified" ? "primary" : "secondary"}
              icon={test.isPending ? <Spinner size="tiny" /> : <PlugConnectedRegular />}
              disabled={busy}
              onClick={() => {
                flow.stop();
                clearInitialTestError();
                test.mutate(id, { onError: () => void refreshConnections(client) });
              }}
            >
              Test connection
            </Button>
          )}
          {canEdit && (
            <Button
              appearance={disconnected ? "primary" : "secondary"}
              icon={<EditRegular />}
              disabled={busy}
              onClick={onEdit}
            >
              {disconnected || (status === "authorization" && !mustAuthorize) ? "Reconnect" : "Edit"}
            </Button>
          )}
          {canManage && !disconnected && (
            <Button
              icon={<PlugDisconnectedRegular />}
              disabled={busy}
              onClick={() => {
                flow.stop();
                test.reset();
                setConfirm("disconnect");
              }}
            >
              {disconnecting ? "Retry disconnect" : "Disconnect"}
            </Button>
          )}
          {canManage && !disconnecting && (!mustAuthorize || disconnected) && (
            <Button icon={<DeleteRegular />} disabled={busy} onClick={() => setConfirm("delete")}>
              Delete
            </Button>
          )}
        </div>
        {test.error && !flow.current && <ErrorState error={test.error} />}
        {active && !!initialTestError && <ErrorState error={initialTestError} />}
        {disconnect.error && <ErrorState error={disconnect.error} />}
        {active && canManage && mustAuthorize && (
          <div className={ui.muted}>Disconnect the account before deleting it.</div>
        )}
        {active && kind === "webhook" && (
          <div>
            Tests use HEAD. Configure notification delivery in <Link to="/automations">Automations</Link>.
          </div>
        )}
        {active && (kind === "strava" || kind === "endurain") && (
          <div>
            {kind === "strava" &&
              (config.auth === "export"
                ? "Testing checks local export configuration only. "
                : config.auth === "web"
                  ? "Scheduled jobs reuse the encrypted website session and sign in again when needed. "
                  : "OAuth provides activity metadata, not original files. ")}
            Manage original uploads and synchronization in <Link to="/fitness">Fitness</Link>.
          </div>
        )}
        {active && kind === "mcp" && (
          <McpTools
            key={connection.updatedAt}
            connection={connection}
            canEdit={canEdit}
            save={saveTools}
            busy={busy}
          />
        )}
        {active && !busy && isProvider(kind) && (
          <ModelCatalog provider={connection} automatic={flow.current?.phase === "authorized"} />
        )}
      </div>
      {canManage && confirm && (
        <ConfirmDialog
          open
          title={`${confirm === "delete" ? "Delete" : "Disconnect"} ${connection.name}?`}
          confirmLabel={confirm === "delete" ? "Delete" : "Disconnect"}
          message={
            confirm === "delete"
              ? "This removes credentials and all access grants. Dependent automations will stop working. This cannot be undone."
              : disconnectMessage(connection)
          }
          busy={changing}
          error={confirm === "delete" ? remove.error : undefined}
          onConfirm={confirmAction}
          onCancel={() => {
            remove.reset();
            setConfirm(undefined);
          }}
        />
      )}
    </EditorDrawer>
  );
}
