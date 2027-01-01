import {
  Button,
  Caption1,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Toast,
  ToastTitle,
  useToastController,
} from "@fluentui/react-components";
import { AddRegular, ArrowSyncRegular } from "@fluentui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  type Connection,
  type ConnectionKind,
  id as connectionId,
  connectionKind,
} from "../../../shared/index.js";
import { api } from "../../api";
import { type usePage, useResource, useSession } from "../../hooks";
import { useMedia } from "../../media";
import {
  EditorDrawer,
  ErrorState,
  Grid,
  type GridColumn,
  Loading,
  Page,
  StatusBadge,
  Time,
  useUiStyles,
} from "../../ui";
import { useAuthorization } from "./Authorization";
import { ConnectionDetails } from "./ConnectionDetails";
import { ConnectionEditor } from "./ConnectionEditor";
import { connectionPermissions, isProvider, methods, services } from "./config";
import { refreshConnections } from "./refresh";

type GridSource = { page: ReturnType<typeof usePage<Connection>> } | { items: Connection[] };

export function ConnectionGrid({
  label,
  actions,
  ...source
}: GridSource & { label: string; actions?: ReactNode }) {
  const ui = useUiStyles();
  const narrow = useMedia("(max-width: 44rem)");
  const { user } = useSession();
  const columns: GridColumn<Connection>[] = [
    {
      key: "name",
      label: "Name",
      value: (item) => item.name,
      interactive: true,
      render: (item) => (
        <div>
          <Link to={`?id=${item.id}`}>{item.name}</Link>
          <div>
            <Caption1 className={ui.muted}>
              {services[item.kind]}
              {item.managed && " · Environment · Read-only"}
            </Caption1>
          </div>
        </div>
      ),
    },
    {
      key: "status",
      label: "Status",
      value: (item) => item.status,
      render: (item) => <StatusBadge status={item.status} />,
    },
    {
      key: "sharing",
      label: "Sharing",
      value: (item) => item.visibility,
      render: (item) => (
        <span>
          {item.visibility === "system"
            ? "System-managed"
            : item.visibility === "shared"
              ? "Shared"
              : "Private"}
          {item.ownerId !== user.id && " · Granted"}
        </span>
      ),
      hidden: narrow,
    },
    {
      key: "lastSuccess",
      label: "Last success",
      value: (item) => item.lastSuccess,
      render: (item) => (item.lastSuccess ? <Time value={item.lastSuccess} /> : "Never"),
      hidden: narrow,
    },
    { key: "type", label: "Type", value: (item) => services[item.kind], hidden: true },
    {
      key: "auth",
      label: "Authentication",
      value: (item) => (item.config.auth ? methods[item.config.auth] : undefined),
      hidden: true,
    },
    {
      key: "owner",
      label: "Owner",
      value: (item) => (item.ownerId === user.id ? user.name : item.ownerId),
      hidden: true,
    },
  ];
  return (
    <Grid
      {...source}
      columns={columns}
      label={label}
      actions={actions}
      empty={`No ${label.toLowerCase()} yet. Use Add to get started.`}
    />
  );
}

const detailKey = (id: string) => ["connections", "detail", id];

function ConnectionOverlay({ kinds }: { kinds: ConnectionKind[] }) {
  const [params, setParams] = useSearchParams();
  const id = connectionId.safeParse(params.get("id")).data?.toLowerCase();
  const kind = connectionKind.safeParse(params.get("new")).data;
  const { dispatchToast } = useToastController();
  const { user } = useSession();
  const [editing, setEditing] = useState<string>();
  const [testFailure, setTestFailure] = useState<{ id: string; error: unknown }>();
  const client = useQueryClient();
  const key = detailKey(id ?? "");
  const cached = client.getQueryData<Connection>(key);
  const detail = useResource(key, (signal) => api.connections.get(id ?? "", signal), {
    enabled: !!id,
    refetchInterval: cached?.status === "disconnecting" ? 5000 : false,
  });
  const connection = detail.data;
  const flow = useAuthorization(
    connection?.status === "disconnecting" || connection?.status === "disconnected" ? undefined : id,
  );
  const close = () => setParams({}, { replace: true });

  function saved(connection: Connection, authorize: boolean, testError?: unknown) {
    client.setQueryData(detailKey(connection.id), connection);
    setTestFailure(testError ? { id: connection.id, error: testError } : undefined);
    dispatchToast(
      <Toast>
        <ToastTitle>{testError ? "Connection saved but sign-in failed" : "Connection saved"}</ToastTitle>
      </Toast>,
      { intent: testError ? "warning" : "success" },
    );
    setEditing(undefined);
    if (!id) setParams({ id: connection.id }, { replace: true });
    void refreshConnections(client);
    if (authorize) void flow.start(connection);
  }

  if (!params.has("id") && kind && kind !== "ollama" && kinds.includes(kind)) {
    return <ConnectionEditor key={kind} kind={kind} onClose={close} onSaved={saved} />;
  }
  if (!id || !connection || detail.error || !kinds.includes(connection.kind)) {
    return (
      <EditorDrawer open title="Connection" onClose={close}>
        {id && detail.isPending ? (
          <Loading />
        ) : (
          <ErrorState
            error={detail.error ?? new Error("This connection or service type is unavailable here.")}
            onRetry={detail.error ? () => detail.refetch() : undefined}
          />
        )}
      </EditorDrawer>
    );
  }
  if (editing === id && connectionPermissions(connection, user).canEdit) {
    return (
      <ConnectionEditor
        key={`${id}:${connection.updatedAt}`}
        kind={connection.kind}
        connection={connection}
        onSaved={saved}
        onClose={() => setEditing(undefined)}
      />
    );
  }
  return (
    <ConnectionDetails
      key={id}
      connection={connection}
      flow={flow}
      initialTestError={testFailure?.id === id ? testFailure?.error : undefined}
      clearInitialTestError={() => setTestFailure(undefined)}
      onClose={close}
      onEdit={() => {
        flow.stop();
        setEditing(id);
      }}
    />
  );
}

interface PageProps {
  title: string;
  description: ReactNode;
  actions?: ReactNode;
  providersOnly?: boolean;
  refreshing: boolean;
  refresh: () => void;
  children: ReactNode;
}

export function ConnectionPage({
  title,
  description,
  actions,
  providersOnly,
  refresh,
  refreshing,
  children,
}: PageProps) {
  const [params, setParams] = useSearchParams();
  const kinds = connectionKind.options.filter((kind) => !providersOnly || isProvider(kind));
  return (
    <Page
      title={title}
      description={description}
      actions={
        <>
          {actions}
          <Button icon={<ArrowSyncRegular />} disabled={refreshing} onClick={refresh}>
            Refresh
          </Button>
          <Menu>
            <MenuTrigger disableButtonEnhancement>
              <Button icon={<AddRegular />} appearance="primary">
                {providersOnly ? "Add provider" : "Add connection"}
              </Button>
            </MenuTrigger>
            <MenuPopover>
              <MenuList aria-label="Service type">
                {kinds
                  .filter((kind) => kind !== "ollama")
                  .map((kind) => (
                    <MenuItem key={kind} onClick={() => setParams({ new: kind })}>
                      {services[kind]}
                    </MenuItem>
                  ))}
              </MenuList>
            </MenuPopover>
          </Menu>
        </>
      }
    >
      {children}
      {(params.has("id") || params.has("new")) && <ConnectionOverlay kinds={kinds} />}
    </Page>
  );
}
