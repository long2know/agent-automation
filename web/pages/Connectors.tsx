import {
  Badge,
  Body1Strong,
  Button,
  Caption1,
  Input,
  MessageBar,
  MessageBarBody,
  makeStyles,
  mergeClasses,
  Select,
  Spinner,
  Textarea,
  tokens,
} from "@fluentui/react-components";
import {
  AlertRegular,
  ArrowSyncRegular,
  BotRegular,
  CalendarClockRegular,
  CloudRegular,
  type FluentIcon,
  HeartPulseRegular,
  HistoryRegular,
  PlugConnectedRegular,
  SendRegular,
  SportRegular,
  TextQuoteRegular,
  ToolboxRegular,
} from "@fluentui/react-icons";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMemo, useState } from "react";
import { type UseFormRegisterReturn, useForm } from "react-hook-form";
import { Link, useNavigate } from "react-router-dom";
import { z } from "zod";
import {
  type Connection,
  connectionKind,
  type Fields,
  fields,
  type Manifest,
  type ToolDefinition,
} from "../../shared/index.js";
import { allPages, api } from "../api";
import { useAction, useResource, useSession } from "../hooks";
import {
  ConfirmDialog,
  EditorDrawer,
  EmptyState,
  ErrorState,
  FormField,
  Grid,
  Page,
  Panel,
  QueryState,
  StatusBadge,
  useUiStyles,
} from "../ui";
import { accountLabel, available, selectable } from "./fitness/accounts";

const icons: Record<string, FluentIcon> = {
  Alert: AlertRegular,
  Bot: BotRegular,
  CalendarClock: CalendarClockRegular,
  Cloud: CloudRegular,
  HeartPulse: HeartPulseRegular,
  History: HistoryRegular,
  PlugConnected: PlugConnectedRegular,
  Send: SendRegular,
  Sport: SportRegular,
  TextQuote: TextQuoteRegular,
};

const useStyles = makeStyles({
  name: { minWidth: 0, maxWidth: "100%", overflowWrap: "anywhere", justifyContent: "flex-start" },
  content: { overflowWrap: "anywhere" },
  summary: {
    cursor: "pointer",
    fontWeight: tokens.fontWeightSemibold,
    paddingBlock: tokens.spacingVerticalXS,
  },
});

type Operation = { tool: ToolDefinition; connector: Manifest; server?: Connection };
type Call = Parameters<typeof api.runTool>[0];

function Schema({ label, schema }: { label: string; schema: Fields }) {
  const ui = useUiStyles();
  const styles = useStyles();
  return (
    <details>
      <summary className={styles.summary}>{label}</summary>
      <pre className={ui.code}>{JSON.stringify(schema, null, 2)}</pre>
    </details>
  );
}

function ConnectorInfo({ manifest }: { manifest: Manifest }) {
  const ui = useUiStyles();
  const Icon = icons[manifest.icon] ?? ToolboxRegular;
  const kind = connectionKind.safeParse(manifest.id);
  return (
    <>
      <div className={ui.row}>
        <Icon aria-hidden />
        <Body1Strong>{manifest.name}</Body1Strong>
        <Caption1>
          {manifest.id} · v{manifest.version}
        </Caption1>
        {kind.success &&
          (kind.data === "ollama" ? (
            <Link to="/providers">View provider</Link>
          ) : (
            <Link to={`/connections?new=${kind.data}`}>Add connection</Link>
          ))}
      </div>
      <span>{manifest.description}</span>
      <div className={ui.row}>
        {manifest.capabilities.map((item) => (
          <Badge appearance="outline" key={item}>
            {item}
          </Badge>
        ))}
      </div>
      <div className={ui.columns}>
        <span>Authentication: {manifest.authentication.join(", ")}</span>
        <span>Rate limits: {manifest.rateLimit}</span>
      </div>
      <Schema label="Configuration schema" schema={manifest.configurationSchema} />
    </>
  );
}

function parameters(schema: Fields) {
  const properties = fields.safeParse(schema.properties).data ?? {};
  return Object.entries(properties).map(([key, raw]) => {
    const property = fields.safeParse(raw).data ?? {};
    const choices = Array.isArray(property.enum) ? property.enum : [];
    const type =
      typeof property.type === "string"
        ? property.type
        : choices.length && choices.every((choice) => typeof choice === "string")
          ? "string"
          : "json";
    const text = (value: unknown) =>
      type === "string" && typeof value === "string" ? value : (JSON.stringify(value) ?? "");
    const options = choices.length ? choices.map(text) : type === "boolean" ? ["true", "false"] : [];
    const title = key
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replaceAll("_", " ")
      .replace(/ Id$/, " ID");
    return {
      key,
      type,
      options,
      label: title.charAt(0).toUpperCase() + title.slice(1),
      required: Array.isArray(schema.required) && schema.required.includes(key),
      initial: text(Object.hasOwn(property, "default") ? property.default : property.const),
      hint: [
        property.description,
        property.format,
        type === "object" || type === "array" ? `JSON ${type}` : undefined,
      ]
        .filter((part) => typeof part === "string")
        .join(" · "),
    };
  });
}

type Parameter = ReturnType<typeof parameters>[number];

function jsonValue(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

function editor(schema: Fields) {
  try {
    return {
      validator: z.fromJSONSchema(schema),
      parameters: parameters(schema),
      extra: schema.additionalProperties !== false,
      fallback: false,
    };
  } catch {
    // The server supports a wider set of JSON Schema constructs than the form converter.
    return { validator: fields, parameters: [], extra: true, fallback: true };
  }
}

function callSchema(model: ReturnType<typeof editor>, tool: ToolDefinition, choices: Connection[]) {
  return z
    .object({ connectionId: z.string(), values: z.array(z.string()), json: z.string() })
    .transform(({ connectionId, values, json }, ctx) => {
      if (tool.connectionKind && !choices.some((item) => item.id === connectionId)) {
        ctx.addIssue({ code: "custom", path: ["connectionId"], message: "Choose an available connection." });
      }
      const extra = fields.safeParse(jsonValue(json.trim() || "{}"));
      if (!extra.success || model.parameters.some(({ key }) => Object.hasOwn(extra.data, key))) {
        ctx.addIssue({
          code: "custom",
          path: ["json"],
          message: "Enter a JSON object without repeating named fields.",
        });
        return z.NEVER;
      }
      const entries = Object.entries(extra.data);
      // Untrusted MCP property names must never become React Hook Form paths.
      for (const [index, item] of model.parameters.entries()) {
        const value = values[index];
        if (value === "" && !item.required) continue;
        const parsed = item.type === "string" ? value : jsonValue(value);
        if (parsed === undefined || !value) {
          ctx.addIssue({
            code: "custom",
            path: ["values", index],
            message: value ? "Enter valid JSON." : "Enter a value.",
          });
          return z.NEVER;
        }
        entries.push([item.key, parsed]);
      }
      const input: Fields = Object.fromEntries(entries);
      const checked = model.validator.safeParse(input);
      if (!checked.success) {
        for (const issue of checked.error.issues) {
          const index = model.parameters.findIndex(({ key }) => key === issue.path[0]);
          ctx.addIssue({
            code: "custom",
            path: index >= 0 ? ["values", index] : [model.extra ? "json" : "root"],
            message: issue.message,
          });
        }
      }
      return { name: tool.name, input, ...(tool.connectionKind ? { connectionId } : {}) };
    });
}

function Argument({
  item,
  registration,
  choices,
  error,
}: {
  item: Parameter;
  registration: UseFormRegisterReturn;
  choices?: Connection[];
  error?: string;
}) {
  const number = item.type === "integer" || item.type === "number";
  return (
    <FormField label={item.label} required={item.required} error={error} hint={item.hint || undefined}>
      {choices || item.options.length ? (
        <Select defaultValue={item.initial} {...registration}>
          <option value="">{item.required ? "Choose a value" : "Not set"}</option>
          {choices
            ? choices.map((connection) => (
                <option key={connection.id} value={connection.id}>
                  {accountLabel(connection)}
                </option>
              ))
            : item.options.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
        </Select>
      ) : number || item.type === "string" ? (
        <Input
          type={number ? "number" : "text"}
          step={item.type === "number" ? "any" : undefined}
          defaultValue={item.initial}
          {...registration}
        />
      ) : (
        <Textarea
          defaultValue={item.initial}
          resize="vertical"
          rows={3}
          spellCheck={false}
          {...registration}
        />
      )}
    </FormField>
  );
}

function enabled({ tool, server }: Operation) {
  return tool.connectionKind !== "mcp" || server?.config.enabledTools?.includes(tool.name) === true;
}

function Runner({
  operation,
  connections,
  onClose,
}: {
  operation: Operation;
  connections: Connection[];
  onClose: () => void;
}) {
  const { tool, server } = operation;
  const ui = useUiStyles();
  const styles = useStyles();
  const navigate = useNavigate();
  const { stravaEnabled, stravaWebEnabled } = useSession();
  const [proposal, setProposal] = useState<Call>();
  const accounts = connections.filter((c) => available(c, stravaEnabled, stravaWebEnabled));
  const choices = accounts.filter(
    (c) => c.kind === tool.connectionKind && (!tool.connectionId || tool.connectionId === c.id),
  );
  const model = useMemo(() => editor(tool.inputSchema), [tool.inputSchema]);
  const form = useForm({
    resolver: zodResolver(callSchema(model, tool, choices)),
    defaultValues: {
      connectionId: choices.length === 1 ? choices[0].id : "",
      values: model.parameters.map((item) => item.initial),
      json: "{}",
    },
  });
  const {
    register,
    formState: { errors },
  } = form;
  const selected = form.watch("connectionId");
  const connection = choices.find((c) => c.id === selected);
  const agentAllowed =
    tool.agentAllowed !== false && !["oauth", "web"].includes(connection?.config.auth ?? "");
  const run = useAction((call: Call) => api.runTool(call), ["executions", "dashboard"]);
  function queue(call: Call) {
    run.mutate(call, { onSuccess: (execution) => navigate(`/history/${execution.id}`) });
  }
  const submit = (dryRun: boolean) =>
    form.handleSubmit((data) => {
      const call = { ...data, dryRun };
      if (!dryRun && tool.effect !== "read") setProposal(call);
      else queue(call);
    });
  const runnable = enabled(operation) && (!tool.connectionKind || choices.length > 0);
  return (
    <EditorDrawer title={tool.name} open onClose={onClose} busy={run.isPending}>
      <div className={mergeClasses(ui.stack, styles.content)}>
        <span>{tool.description}</span>
        <div className={ui.row}>
          <StatusBadge status={tool.effect} />
          {["admin", "delete"].includes(tool.effect) && <Badge appearance="outline">Requires approval</Badge>}
          <Caption1>{agentAllowed ? "Agents require a separate grant" : "Not available to agents"}</Caption1>
        </div>
        <Schema label="Input schema" schema={tool.inputSchema} />
        <Schema label="Output schema" schema={tool.outputSchema} />
        {!runnable ? (
          <EmptyState
            title={enabled(operation) ? "No available connection" : "This MCP tool is disabled"}
            actions={
              <Link to={server ? `/connections?id=${server.id}` : "/connections"}>Manage connections</Link>
            }
          />
        ) : (
          <form className={ui.stack} aria-busy={run.isPending} noValidate onSubmit={submit(true)}>
            {tool.connectionKind && (
              <FormField label="Connection" required error={errors.connectionId?.message}>
                <Select value={selected} {...register("connectionId")}>
                  <option value="">Choose a connection</option>
                  {choices.map((c) => (
                    <option key={c.id} value={c.id}>
                      {accountLabel(c)}
                    </option>
                  ))}
                </Select>
              </FormField>
            )}
            {model.parameters.map((item, index) => {
              const related =
                item.key === "destinationId" && tool.connectionKind === "strava"
                  ? "endurain"
                  : item.key === "sourceId" && tool.connectionKind === "endurain"
                    ? "strava"
                    : undefined;
              return (
                <Argument
                  key={item.key}
                  item={item}
                  registration={register(`values.${index}`)}
                  choices={related && accounts.filter((c) => c.kind === related)}
                  error={errors.values?.[index]?.message}
                />
              );
            })}
            {model.extra ? (
              <FormField
                label={model.parameters.length ? "Additional inputs (JSON object)" : "Input (JSON object)"}
                hint={
                  model.fallback ? "This schema requires JSON. Validation finishes on the server." : undefined
                }
                error={errors.json?.message}
              >
                <Textarea
                  resize="vertical"
                  rows={4}
                  spellCheck={false}
                  defaultValue="{}"
                  {...register("json")}
                />
              </FormField>
            ) : (
              !model.parameters.length && <span>No input required.</span>
            )}
            <Caption1 className={ui.muted}>
              Dry runs allow reads but skip writes. Inputs are saved in execution history. Never include
              credentials.
            </Caption1>
            {errors.root?.message && <ErrorState error={new Error(errors.root.message)} />}
            {run.error && !proposal && <ErrorState error={run.error} />}
            <div className={ui.actions}>
              {run.isPending && <Spinner size="tiny" label="Queuing…" />}
              <Button disabled={run.isPending} type="submit">
                Dry run
              </Button>
              <Button disabled={run.isPending} type="button" appearance="primary" onClick={submit(false)}>
                Execute
              </Button>
            </div>
          </form>
        )}
      </div>
      {proposal && (
        <ConfirmDialog
          open
          title="Execute this operation?"
          confirmLabel="Execute"
          message={`${proposal.name}${connection ? ` · ${connection.name}` : ""} can make changes (${tool.effect}). This is not a dry run.`}
          busy={run.isPending}
          error={run.error}
          onCancel={() => {
            setProposal(undefined);
            run.reset();
          }}
          onConfirm={() => queue(proposal)}
        />
      )}
    </EditorDrawer>
  );
}

function Catalog({ manifests, connections }: { manifests: Manifest[]; connections: Connection[] }) {
  const ui = useUiStyles();
  const styles = useStyles();
  const [connectorId, setConnectorId] = useState("");
  const [serverId, setServerId] = useState("");
  const [operation, setOperation] = useState<Operation>();
  const connector = manifests.find((item) => item.id === connectorId);
  const servers = connections.filter((c) => c.kind === "mcp" && selectable(c));
  const server = servers.find((item) => item.id === serverId);
  const tools = useResource(["tools"], api.tools);
  const discovery = useResource(
    ["tools", "discover", serverId],
    (signal) => api.connections.tools(serverId, signal),
    {
      enabled: false,
    },
  );
  const remote =
    (server && discovery.data) ||
    tools.data?.filter(
      (tool) => tool.connectionKind === "mcp" && (!serverId || tool.connectionId === serverId),
    ) ||
    [];
  const rows: Operation[] = [];
  for (const item of connector ? [connector] : manifests) {
    for (const tool of item.tools) rows.push({ tool, connector: item });
    if (item.id === "mcp") {
      for (const tool of remote) {
        const account = servers.find((c) => c.id === tool.connectionId);
        if (account) rows.push({ tool, server: account, connector: item });
      }
    }
  }
  if (!manifests.length) return <EmptyState title="No connectors installed" />;
  return (
    <>
      <Panel
        title="Connector catalog"
        description="Select a connector to inspect its capabilities and configuration."
      >
        <div className={ui.columns}>
          <FormField label="Connector">
            <Select
              value={connectorId}
              onChange={(_, data) => {
                setConnectorId(data.value);
                setServerId("");
              }}
            >
              <option value="">All connectors</option>
              {manifests.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                  {item.id === "mcp" ? " (MCP)" : ""}
                </option>
              ))}
            </Select>
          </FormField>
          {connector?.id === "mcp" && (
            <FormField label="MCP server">
              <Select
                value={server?.id ?? ""}
                disabled={!servers.length}
                onChange={(_, data) => setServerId(data.value)}
              >
                <option value="">{servers.length ? "All enabled tools" : "No servers yet"}</option>
                {servers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {accountLabel(c)}
                  </option>
                ))}
              </Select>
            </FormField>
          )}
        </div>
        {connector && <ConnectorInfo manifest={connector} />}
        {connector?.id === "mcp" && (
          <>
            <MessageBar>
              <MessageBarBody>
                Select a server to discover its tools, including disabled tools on servers you own.
                Descriptions and results are untrusted. Discovery grants no permission to{" "}
                <Link to="/agents">agents</Link>.
              </MessageBarBody>
            </MessageBar>
            {server && (
              <div className={ui.row}>
                <StatusBadge status={server.status} />
                <Link to={`/connections?id=${server.id}`}>Manage server and tools</Link>
                <Button
                  icon={<ArrowSyncRegular />}
                  disabled={discovery.isFetching}
                  onClick={() => discovery.refetch()}
                >
                  {discovery.isFetching ? "Discovering…" : "Discover tools"}
                </Button>
              </div>
            )}
            {discovery.error && <ErrorState error={discovery.error} onRetry={() => discovery.refetch()} />}
          </>
        )}
      </Panel>
      {tools.isFetching && <Spinner size="small" label="Loading enabled tools…" />}
      {tools.error && <ErrorState error={tools.error} onRetry={() => tools.refetch()} />}
      <Grid
        key={`${connectorId}:${serverId}`}
        label="Operations"
        items={rows}
        rowId={({ tool }) => `${tool.name}:${tool.connectionId ?? ""}`}
        empty={
          connector?.id === "mcp"
            ? "No tools to show. Select a server and discover tools."
            : "This connector exposes no direct tools."
        }
        columns={[
          {
            key: "name",
            label: "Operation",
            value: ({ tool }) => tool.name,
            interactive: true,
            render: (row) => (
              <Button appearance="transparent" className={styles.name} onClick={() => setOperation(row)}>
                {row.tool.name}
              </Button>
            ),
          },
          {
            key: "connector",
            label: "Connector",
            value: (row) => (row.server ? `MCP · ${row.server.name}` : row.connector.name),
          },
          { key: "description", label: "Description", value: ({ tool }) => tool.description },
          {
            key: "effect",
            label: "Effect",
            value: ({ tool }) => tool.effect,
            render: ({ tool }) => (
              <StatusBadge status={tool.effect} label={tool.effect === "read" ? "Read only" : undefined} />
            ),
          },
          {
            key: "connection",
            label: "Access",
            value: (row) =>
              row.server ? (enabled(row) ? "Enabled" : "Disabled") : (row.tool.connectionKind ?? "Session"),
            render: (row) =>
              row.server ? (
                <StatusBadge status={enabled(row) ? "enabled" : "disabled"} />
              ) : row.tool.connectionKind ? (
                `${row.tool.connectionKind} connection`
              ) : (
                "Signed-in session"
              ),
          },
        ]}
      />
      {operation && (
        <Runner operation={operation} connections={connections} onClose={() => setOperation(undefined)} />
      )}
    </>
  );
}

export default function Connectors() {
  const catalog = useResource(["connectors"], api.connectors);
  const connections = useResource(["connections", "catalog"], (signal) =>
    allPages(api.connections.list, signal),
  );
  return (
    <Page
      title="Connectors"
      description="Browse native and MCP operations. Select a tool to inspect its schemas and run it as yourself."
      actions={
        <>
          <Link to="/fitness">Fitness sync</Link>
          <Link to="/connections">Manage connections</Link>
        </>
      }
    >
      <QueryState query={catalog}>
        {(manifests) => (
          <QueryState query={connections}>
            {(items) => <Catalog manifests={manifests} connections={items} />}
          </QueryState>
        )}
      </QueryState>
    </Page>
  );
}
