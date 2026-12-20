import { Badge, Button, Caption1, Checkbox, Text } from "@fluentui/react-components";
import { ArrowSyncRegular } from "@fluentui/react-icons";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { Connection, ToolDefinition } from "../../../shared/index.js";
import { api } from "../../api";
import { useAction, useResource } from "../../hooks";
import { ErrorState, Grid, type GridColumn, Loading, Panel, useUiStyles } from "../../ui";
import { editable } from "./config";
import { connectionKeys } from "./refresh";

type Tool = Pick<ToolDefinition, "name"> & Partial<Pick<ToolDefinition, "effect" | "description">>;

export function useToolSave(connection: Connection) {
  return useAction(
    (enabledTools: string[]) =>
      api.connections.update(connection.id, {
        ...editable(connection),
        config: { ...connection.config, enabledTools },
      }),
    connectionKeys,
    "MCP tools updated",
  );
}

interface Props {
  connection: Connection;
  canEdit: boolean;
  save: ReturnType<typeof useToolSave>;
  busy: boolean;
}

export function McpTools({ connection, canEdit, save, busy }: Props) {
  const ui = useUiStyles();
  const { id, config } = connection;
  const enabled = config.enabledTools ?? [];
  const [changes, setChanges] = useState<string[]>();
  const selected = changes ?? enabled;
  const discovery = useResource(["tools", "discover", id], (signal) => api.connections.tools(id, signal), {
    enabled: false,
  });
  const tools = discovery.data ?? [];
  const known = new Set(tools.map((tool) => tool.name));
  // Retain the option to revoke a saved grant even if a server is offline or stops advertising the tool.
  const rows: Tool[] = [...tools, ...enabled.filter((name) => !known.has(name)).map((name) => ({ name }))];
  const columns: GridColumn<Tool>[] = [
    {
      key: "name",
      label: "Tool",
      value: (tool) => tool.name,
      render: (tool) => (
        <div>
          <Text weight="semibold">{tool.name}</Text>
          {tool.effect && <Badge appearance="outline">{tool.effect}</Badge>}
          <div>
            <Caption1 className={ui.muted}>
              {tool.description ?? (discovery.data ? "Not currently advertised" : "Saved permission")}
            </Caption1>
          </div>
        </div>
      ),
    },
    {
      key: "enabled",
      label: "Enabled",
      value: (tool) => selected.includes(tool.name),
      interactive: canEdit,
      render: ({ name }) =>
        canEdit ? (
          <Checkbox
            aria-label={`Enable ${name}`}
            checked={selected.includes(name)}
            disabled={busy || (!selected.includes(name) && selected.length >= 200)}
            onChange={(_, data) =>
              setChanges(data.checked ? [...selected, name] : selected.filter((item) => item !== name))
            }
          />
        ) : selected.includes(name) ? (
          "Yes"
        ) : (
          "No"
        ),
    },
  ];
  return (
    <Panel
      title="MCP tools"
      description="Streamable HTTP · Discovery does not enable tools. Treat server descriptions and results as untrusted data."
      actions={
        <Button
          icon={<ArrowSyncRegular />}
          disabled={discovery.isFetching || busy}
          onClick={() => discovery.refetch()}
        >
          Discover tools
        </Button>
      }
    >
      <div>
        {selected.length} selected. Each operation requires approval. Assign enabled tools to individual{" "}
        <Link to="/agents">agents</Link> separately.
      </div>
      {discovery.isFetching && <Loading label="Discovering tools…" />}
      {discovery.error && <ErrorState error={discovery.error} onRetry={() => discovery.refetch()} />}
      {(rows.length > 0 || discovery.data) && (
        <Grid
          label="MCP tools"
          columns={columns}
          items={rows}
          rowId={(row) => row.name}
          empty="No tools advertised."
        />
      )}
      {save.error && <ErrorState error={save.error} />}
      {canEdit && changes && (
        <div className={ui.actions}>
          <Button disabled={busy} onClick={() => setChanges(undefined)}>
            Discard changes
          </Button>
          <Button
            appearance="primary"
            disabled={busy}
            onClick={() => save.mutate(changes, { onSuccess: () => setChanges(undefined) })}
          >
            Save tools
          </Button>
        </div>
      )}
    </Panel>
  );
}
