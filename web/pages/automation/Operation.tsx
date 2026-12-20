import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Badge,
  Caption1,
  Checkbox,
  Input,
  Select,
  Switch,
} from "@fluentui/react-components";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { Fields, ToolDefinition } from "../../../shared/index.js";
import { useSession } from "../../hooks";
import { FormField, useUiStyles } from "../../ui";
import {
  isSync,
  jsonText,
  previewTool,
  readFields,
  type StepProps,
  syncTool,
  type ToolDraft,
} from "./definitions";
import {
  AutomationField,
  Choice,
  ConnectionField,
  DateTimeField,
  TemplateField,
  useEditorStyles,
} from "./Fields";

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

function SyncOptions({
  input,
  onChange,
  zone,
}: {
  input: Fields;
  onChange: (input: Fields) => void;
  zone: string;
}) {
  const styles = useEditorStyles();
  const update = (key: string, value: unknown) => onChange({ ...input, [key]: value });
  function numeric(field: string, label: string, min: number, max: number, fallback?: number) {
    const value = input[field];
    return (
      <FormField label={label}>
        <Input
          type="number"
          min={min}
          max={max}
          value={
            typeof value === "number"
              ? String(value)
              : value === undefined && fallback !== undefined
                ? String(fallback)
                : ""
          }
          onChange={(event) =>
            update(
              field,
              !event.currentTarget.value && fallback === undefined
                ? undefined
                : event.currentTarget.valueAsNumber,
            )
          }
        />
      </FormField>
    );
  }
  function sports(field: "include" | "exclude", label: string) {
    const names = input[field];
    return (
      <FormField label={label} hint="Comma-separated, e.g. Run, Walk, Hike">
        <Input
          value={Array.isArray(names) ? names.join(",") : ""}
          onChange={(_, data) => update(field, data.value ? data.value.split(",") : [])}
          onBlur={() => {
            if (Array.isArray(names)) update(field, names.map((item) => text(item).trim()).filter(Boolean));
          }}
        />
      </FormField>
    );
  }
  return (
    <>
      <div className={styles.fields}>
        <ConnectionField
          label="Destination (Endurain)"
          kind="endurain"
          value={text(input.destinationId)}
          onChange={(destinationId) => update("destinationId", destinationId)}
        />
        {numeric("count", "Maximum activities", 1, 10000, 20)}
      </div>
      <div className={styles.compact}>
        <Checkbox
          label="Incremental sync with overlap"
          checked={input.incremental === true}
          onChange={(_, data) => update("incremental", data.checked === true)}
        />
        {input.incremental === true && numeric("overlapHours", "Overlap (hours)", 0, 720, 48)}
        <Checkbox
          label="Update previously synchronized activities"
          checked={input.updateExisting === true}
          onChange={(_, data) => update("updateExisting", data.checked === true)}
        />
      </div>
      <Accordion collapsible>
        <AccordionItem value="filters">
          <AccordionHeader>Activity filters, date range and archive</AccordionHeader>
          <AccordionPanel>
            <div className={styles.fields}>
              {numeric("days", "Last N days", 1, 36500)}
              {numeric("archiveDays", "Archive retention (days)", 0, 3650, 0)}
              <DateTimeField
                label="Start (inclusive)"
                zone={zone}
                value={text(input.after)}
                onChange={(at) => update("after", at || undefined)}
              />
              <DateTimeField
                label="End (exclusive)"
                zone={zone}
                value={text(input.before)}
                onChange={(at) => update("before", at || undefined)}
              />
              {sports("include", "Include sports")}
              {sports("exclude", "Exclude sports")}
            </div>
          </AccordionPanel>
        </AccordionItem>
      </Accordion>
    </>
  );
}

type Props = StepProps<ToolDraft> & {
  tools: ToolDefinition[];
  hybrid: boolean;
  zone: string;
  jobId?: string;
};

export function Operation({ step, change, variables, error, tools, hybrid, zone, jobId }: Props) {
  const ui = useUiStyles();
  const styles = useEditorStyles();
  const { user } = useSession();
  const input = readFields(step.input);
  const sync = isSync(step.tool);
  const target = step.tool === "automations.getStatus" || step.tool === "automations.run";
  const [raw, setRaw] = useState(!input || step.input.includes("{{"));
  const permitted = hybrid ? tools.filter((tool) => tool.connectionKind !== "endurain") : tools;
  const names = [...new Set(permitted.map((tool) => tool.name))].sort();
  const available = permitted.filter((tool) => tool.name === step.tool);
  const definition = available.find((tool) => tool.connectionId === step.connectionId) ?? available[0];
  const mandatory = definition?.effect === "admin" || definition?.effect === "delete";
  const required = definition?.inputSchema.required;
  return (
    <>
      {sync ? (
        <>
          <Choice
            label="Operation"
            value={step.tool}
            onChange={(tool) => change({ tool })}
            choices={[
              [syncTool, "Synchronize activities"],
              [previewTool, "Preview only · no imports"],
            ]}
          />
          <ConnectionField
            label="Source (Strava)"
            kind="strava"
            value={step.connectionId}
            error={error("connectionId")}
            allow={(c) => c.ownerId === user.id && (!hybrid || c.config.auth === "export")}
            onChange={(connectionId) => change({ connectionId })}
          />
          <Caption1 className={ui.muted}>
            Supply original files in{" "}
            <Link to="/fitness" target="_blank" rel="noreferrer">
              Fitness
            </Link>
            .
            {hybrid
              ? " Workflows with agents or Web IQ require your own exported data, not Strava API data."
              : " No AI provider is required for sync."}
          </Caption1>
        </>
      ) : (
        <>
          <FormField
            label="Connector operation"
            required
            error={error("tool")}
            hint={names.length === 0 ? "No tools available. Check your connectors." : undefined}
          >
            <Select
              value={step.tool}
              onChange={(_, { value: tool }) => {
                const binding = permitted.find((item) => item.name === tool);
                change({ tool, connectionId: binding?.connectionKind ? "" : undefined, input: "{}" });
                setRaw(false);
              }}
            >
              <option value="">Choose a tool</option>
              {step.tool && !names.includes(step.tool) && (
                <option value={step.tool} disabled>
                  {step.tool} · Unavailable
                </option>
              )}
              {names.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </Select>
          </FormField>
          {definition && (
            <div className={ui.row}>
              <Badge appearance="outline">{definition.effect}</Badge>
              <span>{definition.description}</span>
            </div>
          )}
          {definition?.connectionKind && (
            <ConnectionField
              label="Connection"
              kind={definition.connectionKind}
              value={step.connectionId}
              error={error("connectionId")}
              allow={(c) =>
                available.some((tool) => tool.connectionId === c.id) &&
                (c.kind !== "strava" || (c.ownerId === user.id && (!hybrid || c.config.auth === "export")))
              }
              onChange={(connectionId) => change({ connectionId })}
            />
          )}
        </>
      )}
      {input && !raw && sync ? (
        <SyncOptions zone={zone} input={input} onChange={(next) => change({ input: jsonText(next) })} />
      ) : input && !raw && target ? (
        <AutomationField
          label="Target automation"
          value={text(input.automationId)}
          error={error("input")}
          excludeId={step.tool === "automations.run" ? jobId : undefined}
          onChange={(automationId) => change({ input: jsonText({ ...input, automationId }) })}
        />
      ) : (
        <div className={styles.compact}>
          <TemplateField
            label="Tool input (JSON)"
            value={step.input}
            variables={variables}
            json
            onChange={(input) => change({ input })}
            error={error("input")}
            hint="Use a JSON object. Quote variables; a whole-field reference keeps its original type. Never enter credentials."
          />
          {Array.isArray(required) && required.length > 0 && (
            <Caption1>Required keys: {required.filter((key) => typeof key === "string").join(", ")}</Caption1>
          )}
          {definition && (
            <Accordion collapsible>
              <AccordionItem value="schema">
                <AccordionHeader>Input schema</AccordionHeader>
                <AccordionPanel>
                  <pre className={ui.code}>{jsonText(definition.inputSchema)}</pre>
                </AccordionPanel>
              </AccordionItem>
            </Accordion>
          )}
        </div>
      )}
      {(sync || target) && (
        <Switch
          checked={raw || !input}
          disabled={!input}
          label="Edit input as JSON"
          onChange={(_, data) => setRaw(data.checked)}
        />
      )}
      <div className={styles.compact}>
        <Checkbox
          checked={mandatory || step.approval}
          disabled={mandatory}
          label="Require approval before execution"
          onChange={(_, data) => change({ approval: data.checked === true })}
        />
        <Caption1 className={ui.muted}>
          {mandatory
            ? "Administrative and delete operations always require approval."
            : "This step authorizes the selected tool and connection. Approval applies only to the exact action and inputs."}
        </Caption1>
      </div>
    </>
  );
}
