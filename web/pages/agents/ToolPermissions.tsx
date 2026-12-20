import { Button, Caption1, MessageBar, MessageBarBody, Select } from "@fluentui/react-components";
import { AddRegular, DeleteRegular } from "@fluentui/react-icons";
import { useState } from "react";
import { Controller, type UseFormReturn, useFieldArray } from "react-hook-form";
import { Link } from "react-router-dom";
import type { z } from "zod";
import type { AgentInput, ToolDefinition, ToolGrant } from "../../../shared/index.js";
import { api } from "../../api";
import { useResource } from "../../hooks";
import { ErrorState, FormField, Panel, StatusBadge, useUiStyles } from "../../ui";
import { searchLabels, searchProvider } from "../chat/search";
import { type agentEditor, jsonText, permissionDraft, syncTool } from "./definitions";
import { JsonField, useChoices } from "./Fields";

export type AgentForm = UseFormReturn<z.input<typeof agentEditor>, unknown, AgentInput>;

function binding(tool: Pick<ToolGrant, "name" | "connectionId">) {
  return `${tool.name}:${tool.connectionId ?? ""}`;
}

const maxGrants = 100;

export function ToolPermissions({ form }: { form: AgentForm }) {
  const ui = useUiStyles();
  const [selection, setSelection] = useState("");
  const {
    control,
    register,
    formState: { errors },
  } = form;
  const { fields, append, remove } = useFieldArray({ control, name: "tools" });
  const tools = useResource(["tools"], api.tools);
  const connections = useChoices("connections", api.connections.list);
  const available = (connections.data ?? []).filter(
    (c) => c.status !== "disconnected" && c.status !== "disconnecting",
  );
  const byId = new Map(available.map((connection) => [connection.id, connection]));
  const catalog = (tools.data ?? []).filter((tool) => {
    if (tool.agentAllowed === false) return false;
    const search = searchProvider(tool.name);
    if (search === "azure") return tool.connectionId && byId.get(tool.connectionId)?.kind === "azure";
    if (search) return !tool.connectionId && !tool.connectionKind;
    return tool.connectionId ? byId.has(tool.connectionId) : !tool.connectionKind;
  });
  const assigned = new Set(fields.map(binding));
  const options = catalog.filter((tool) => !assigned.has(binding(tool)));
  const searches = options.filter((tool) => searchProvider(tool.name));
  const selected = options.find((tool) => binding(tool) === selection);
  const destinations = available.filter((c) => c.kind === "endurain");
  const loading = tools.isPending || connections.isPending;

  function connection(tool: Pick<ToolDefinition, "name" | "connectionId">) {
    const search = searchProvider(tool.name);
    if (!tool.connectionId) return search ? searchLabels[search] : "Built in";
    const found = byId.get(tool.connectionId);
    const label = search ? searchLabels[search] : found?.kind;
    return found ? `${found.name} · ${label} · ${found.id.slice(0, 8)}` : tool.connectionId;
  }
  function option(tool: ToolDefinition) {
    return (
      <option key={binding(tool)} value={binding(tool)}>
        {tool.name} · {connection(tool)} · {tool.effect}
      </option>
    );
  }
  function add() {
    if (!selected) return;
    const { name, connectionId, effect } = selected;
    append(permissionDraft({ name, connectionId, mode: effect === "read" ? "read" : "ask" }));
    setSelection("");
  }
  return (
    <div className={ui.stack}>
      <Caption1 className={ui.muted}>
        Unlisted tools are denied. Each permission applies only to the chosen operation and connection. Delete
        and administrative actions always require human approval.
      </Caption1>
      <FormField
        label="Tool and connection"
        error={errors.tools?.root?.message ?? errors.tools?.message}
        hint={<Link to="/connections">Manage connections and enabled MCP tools</Link>}
      >
        <Select
          value={selected ? selection : ""}
          onChange={(_, data) => setSelection(data.value)}
          disabled={loading || !options.length || fields.length >= maxGrants}
        >
          <option value="">
            {loading ? "Loading…" : !options.length ? "No more available tools" : "Select a tool"}
          </option>
          {searches.length > 0 && <optgroup label="Web search">{searches.map(option)}</optgroup>}
          {options.filter((tool) => !searchProvider(tool.name)).map(option)}
        </Select>
      </FormField>
      {(searches.length > 0 || fields.some((grant) => searchProvider(grant.name))) && (
        <Caption1 className={ui.muted}>
          Web search sends queries to the granted provider. Choose “Ask before execution” to review each
          query. Azure Web IQ requires a tool-enabled Responses deployment on the same Azure connection.
        </Caption1>
      )}
      <div className={ui.row}>
        <Button
          type="button"
          icon={<AddRegular />}
          disabled={!selected || fields.length >= maxGrants}
          onClick={add}
        >
          Add tool
        </Button>
        <Caption1>
          {fields.length}/{maxGrants} configured
        </Caption1>
      </div>
      {tools.error && <ErrorState error={tools.error} onRetry={() => tools.refetch()} />}
      {connections.error && <ErrorState error={connections.error} onRetry={() => connections.refetch()} />}
      {fields.map((grant, index) => {
        const tool = catalog.find((t) => binding(t) === binding(grant));
        const error = errors.tools?.[index];
        const sync = grant.name === syncTool;
        return (
          <Panel
            key={grant.id}
            title={grant.name}
            description={connection(grant)}
            actions={
              <Button
                type="button"
                icon={<DeleteRegular />}
                size="small"
                aria-label={`Remove ${grant.name} · ${connection(grant)}`}
                onClick={() => remove(index)}
              >
                Remove
              </Button>
            }
          >
            {tool ? (
              <>
                <div className={ui.row}>
                  <StatusBadge status={tool.effect} />
                  <Caption1>{tool.description}</Caption1>
                </div>
                <details>
                  <summary>Input and output schemas</summary>
                  <pre className={ui.code}>
                    {jsonText({ input: tool.inputSchema, output: tool.outputSchema })}
                  </pre>
                </details>
              </>
            ) : (
              !loading && (
                <MessageBar intent="warning">
                  <MessageBarBody>
                    This binding is not currently available to agents. Check the connection or remove the
                    permission.
                  </MessageBarBody>
                </MessageBar>
              )
            )}
            <div className={ui.columns}>
              <FormField label="Permission" error={error?.mode?.message}>
                <Select {...register(`tools.${index}.mode`)}>
                  <option value="deny">Deny</option>
                  <option value="ask">Ask before execution</option>
                  <option value="read" disabled={!!tool && tool.effect !== "read"}>
                    Read only
                  </option>
                  <option value="allow">Allow this operation</option>
                </Select>
              </FormField>
              {sync && (
                <FormField
                  label="Destination"
                  error={error?.destination?.message}
                  hint="Required to permit imports. Only this Endurain connection may be used."
                >
                  <Controller
                    name={`tools.${index}.destination`}
                    control={control}
                    render={({ field }) => (
                      <Select {...field}>
                        <option value="">Select destination</option>
                        {field.value && !destinations.some((item) => item.id === field.value) && (
                          <option value={field.value} disabled>
                            Unavailable · {field.value}
                          </option>
                        )}
                        {destinations.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.name} · {item.id.slice(0, 8)}
                          </option>
                        ))}
                      </Select>
                    )}
                  />
                </FormField>
              )}
            </div>
            <JsonField
              label={sync ? "Additional constraints (JSON)" : "Constraints (JSON)"}
              hint="Optional exact argument values. Each supplied key and value must match the tool call. Do not enter secrets."
              registration={register(`tools.${index}.constraints`)}
              error={error?.constraints?.message}
            />
          </Panel>
        );
      })}
    </div>
  );
}
