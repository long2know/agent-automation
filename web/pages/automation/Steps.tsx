import {
  Badge,
  Body1Strong,
  Button,
  Caption1,
  Checkbox,
  Input,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  makeStyles,
  mergeClasses,
  tokens,
} from "@fluentui/react-components";
import { AddRegular, ArrowDownRegular, ArrowUpRegular, DeleteRegular } from "@fluentui/react-icons";
import { useId } from "react";
import { useFieldArray, useFormContext, useWatch } from "react-hook-form";
import { type AutomationInput, type Condition, isModelStep } from "../../../shared/index.js";
import { api } from "../../api";
import { useResource } from "../../hooks";
import { ErrorState, FormField, Loading, useUiStyles } from "../../ui";
import { AgentFields } from "./AgentFields";
import { type Draft, type DraftStep, isSync, newStep, type StepKind, stepLabels } from "./definitions";
import { Choice, ConnectionField, TemplateField, useAgents, useEditorStyles } from "./Fields";
import { Operation } from "./Operation";
import { outputPaths } from "./variables";

const useStyles = makeStyles({
  list: { listStyleType: "none", margin: 0, padding: 0 },
  step: { justifyContent: "flex-start", textAlign: "left", overflowWrap: "anywhere" },
  selected: { backgroundColor: tokens.colorBrandBackground2, color: tokens.colorBrandForeground1 },
});

const stepKinds: StepKind[] = [
  "tool",
  "sync",
  "agent",
  "health",
  "condition",
  "transform",
  "approval",
  "notify",
  "wait",
  "stop",
];

function ConditionFields({
  label,
  value,
  onChange,
  variables,
  error,
}: {
  label: string;
  value: Condition;
  onChange: (value: Condition) => void;
  variables: string[];
  error?: string;
}) {
  const styles = useEditorStyles();
  const list = useId();
  const { operator, value: expected } = value;
  const type =
    expected === null
      ? "null"
      : typeof expected === "boolean"
        ? "boolean"
        : typeof expected === "number"
          ? "number"
          : "text";
  return (
    <div className={styles.fields}>
      <FormField label={label} required hint="Earlier output path, without braces." error={error}>
        <Input
          value={value.path}
          maxLength={200}
          input={{ list, autoComplete: "off" }}
          onChange={(_, data) => onChange({ ...value, path: data.value })}
        />
      </FormField>
      <datalist id={list}>
        {variables.map((path) => (
          <option key={path} value={path} />
        ))}
      </datalist>
      <Choice
        label="Comparison"
        value={operator}
        choices={[
          ["exists", "Exists"],
          ["changed", "Changed"],
          ["eq", "Equals"],
          ["ne", "Does not equal"],
          ["lt", "Less than"],
          ["lte", "At most"],
          ["gt", "Greater than"],
          ["gte", "At least"],
        ]}
        hint={operator === "changed" ? "Compare with the last successful non-dry run." : undefined}
        onChange={(next) =>
          onChange({
            path: value.path,
            operator: next,
            value:
              next === "changed" || next === "exists"
                ? undefined
                : next === "eq" || next === "ne"
                  ? expected === undefined
                    ? ""
                    : expected
                  : typeof expected === "string" || typeof expected === "number"
                    ? expected
                    : 0,
          })
        }
      />
      {operator !== "changed" && operator !== "exists" && (
        <>
          <Choice
            label="Value type"
            value={type}
            choices={
              operator === "eq" || operator === "ne"
                ? [
                    ["text", "Text or variable"],
                    ["number", "Number"],
                    ["boolean", "Boolean"],
                    ["null", "Null"],
                  ]
                : [
                    ["text", "Text or variable"],
                    ["number", "Number"],
                  ]
            }
            onChange={(kind) =>
              onChange({
                ...value,
                value: kind === "null" ? null : kind === "boolean" ? true : kind === "number" ? 0 : "",
              })
            }
          />
          {type === "boolean" ? (
            <Choice
              label="Expected value"
              value={expected ? "true" : "false"}
              choices={[
                ["true", "True"],
                ["false", "False"],
              ]}
              onChange={(next) => onChange({ ...value, value: next === "true" })}
            />
          ) : (
            type !== "null" && (
              <FormField label="Expected value">
                <Input
                  type={type === "number" ? "number" : "text"}
                  step="any"
                  value={Number.isNaN(expected) ? "" : String(expected ?? "")}
                  onChange={(event, data) =>
                    onChange({
                      ...value,
                      value: type === "number" ? event.currentTarget.valueAsNumber : data.value,
                    })
                  }
                />
              </FormField>
            )
          )}
        </>
      )}
    </div>
  );
}

type Props = {
  selected: number;
  select: (index: number) => void;
  jobId?: string;
  errorAt: (path: string) => string | undefined;
};

export function Steps({ selected, select, jobId, errorAt }: Props) {
  const styles = useStyles();
  const editor = useEditorStyles();
  const ui = useUiStyles();
  const { control, setValue, getValues, formState } = useFormContext<Draft, unknown, AutomationInput>();
  const { fields, append, move, remove } = useFieldArray({ name: "steps", keyName: "rowKey", control });
  const steps = useWatch({ control, name: "steps" });
  const hybrid = steps.some(isModelStep);
  const agents = useAgents(steps.some((step) => step.kind === "agent"));
  const tools = useResource(["tools"], api.tools, {
    enabled: steps.some(
      (step) =>
        (step.kind === "tool" && !isSync(step.tool)) ||
        (step.kind === "agent" && agents.data?.some((a) => a.id === step.agentId && a.tools.length > 0)),
    ),
  });
  const current = steps[selected];
  const previous = steps.slice(0, selected);
  const variables = outputPaths(previous, agents.data ?? [], tools.data ?? []);
  const path = `steps.${selected}` as const;
  const error = (field: string) => errorAt(`${path}.${field}`);

  function change(patch: Partial<DraftStep>) {
    // ModelPicker can update provider, model and reasoning in the same event.
    const next = Object.assign({}, getValues(path), patch);
    setValue(path, next, { shouldDirty: true, shouldValidate: formState.isSubmitted });
  }

  function add(kind: StepKind) {
    setValue("type", "workflow", { shouldDirty: true });
    append(newStep(kind, steps), { shouldFocus: false });
    select(steps.length);
  }

  function reorder(to: number) {
    move(selected, to);
    select(to);
  }

  function fieldsFor(step: DraftStep) {
    const props = { change, variables, error };
    switch (step.kind) {
      case "agent":
        return agents.isPending ? (
          <Loading label="Loading agents…" />
        ) : (
          <AgentFields {...props} step={step} agents={agents.data ?? []} tools={tools.data ?? []} />
        );
      case "tool":
        return !isSync(step.tool) && tools.isPending ? (
          <Loading label="Loading operations…" />
        ) : (
          <Operation
            {...props}
            step={step}
            tools={tools.data ?? []}
            hybrid={hybrid}
            zone={getValues("trigger.timezone")}
            jobId={jobId}
          />
        );
      case "health":
        return (
          <ConnectionField
            label="Connection to check"
            value={step.connectionId}
            onChange={(connectionId) => change({ connectionId })}
            error={error("connectionId")}
          />
        );
      case "condition":
        return (
          <>
            <Caption1>Continue if true. Stop the entire workflow if false.</Caption1>
            <ConditionFields
              label="Output path"
              value={step.condition}
              onChange={(condition) => change({ condition })}
              variables={variables}
              error={error("condition")}
            />
          </>
        );
      case "transform":
        return (
          <TemplateField
            label="Output (JSON)"
            json
            rows={6}
            value={step.value}
            variables={variables}
            hint={
              'Build an object from earlier outputs, e.g. {"count":"{{sync.syncedCount}}"}. No code is executed.'
            }
            onChange={(value) => change({ value })}
            error={error("value")}
          />
        );
      case "notify":
      case "approval":
        return (
          <>
            <TemplateField
              label={step.kind === "notify" ? "Message" : "Approval request"}
              value={step.message}
              variables={variables}
              maxLength={step.kind === "notify" ? 16000 : 2000}
              error={error("message")}
              hint={
                step.kind === "notify"
                  ? "Sent when this step runs, independently of completion notifications."
                  : "The workflow pauses for a decision. Set the expiry in Limits."
              }
              onChange={(message) => change({ message })}
            />
            {step.kind === "notify" && (
              <ConnectionField
                label="Send to"
                kind="webhook"
                optional="In-app only"
                value={step.channelId}
                onChange={(channelId) => change({ channelId: channelId || undefined })}
              />
            )}
          </>
        );
      case "wait":
        return (
          <FormField
            label="Delay (seconds)"
            required
            hint="Between 1 second and 7 days."
            error={error("seconds")}
          >
            <Input
              type="number"
              min={1}
              max={604800}
              value={Number.isFinite(step.seconds) ? String(step.seconds) : ""}
              onChange={(event) => change({ seconds: event.currentTarget.valueAsNumber })}
            />
          </FormField>
        );
      case "stop":
        return <span>End the workflow here. Use a guard to stop only when a condition is met.</span>;
    }
  }

  return (
    <div className={ui.stack}>
      <div className={mergeClasses(ui.row, editor.between)}>
        <Body1Strong>
          {steps.length
            ? `${steps.length} ${steps.length === 1 ? "step" : "steps"}`
            : "Choose your first step"}
        </Body1Strong>
        <Menu>
          <MenuTrigger disableButtonEnhancement>
            <Button
              type="button"
              appearance={steps.length ? "secondary" : "primary"}
              icon={<AddRegular />}
              disabled={steps.length >= 50}
            >
              Add step
            </Button>
          </MenuTrigger>
          <MenuPopover>
            <MenuList>
              {stepKinds.map((kind) => (
                <MenuItem
                  key={kind}
                  disabled={!steps.length && kind === "condition"}
                  onClick={() => add(kind)}
                >
                  {stepLabels[kind]}
                </MenuItem>
              ))}
            </MenuList>
          </MenuPopover>
        </Menu>
      </div>
      {steps.length === 0 && (
        <span>
          Start with a connector, an agent or another operation. Later steps can reference earlier outputs.
        </span>
      )}
      {steps.length > 1 && (
        <ol className={mergeClasses(styles.list, editor.compact)} aria-label="Workflow steps">
          {fields.map(({ rowKey }, index) => {
            const step = steps[index];
            if (!step) return null;
            const kind = step.kind === "tool" && isSync(step.tool) ? "sync" : step.kind;
            return (
              <li key={rowKey}>
                <Button
                  type="button"
                  appearance="subtle"
                  aria-pressed={index === selected}
                  className={mergeClasses(ui.fullWidth, styles.step, index === selected && styles.selected)}
                  onClick={() => select(index)}
                >
                  {index + 1}. {stepLabels[kind]} · {step.id}
                  {step.when && " · Conditional"}
                  {errorAt(`steps.${index}`) && <Badge color="danger">Check step</Badge>}
                </Button>
              </li>
            );
          })}
        </ol>
      )}
      {agents.error && <ErrorState error={agents.error} onRetry={() => agents.refetch()} />}
      {tools.error && <ErrorState error={tools.error} onRetry={() => tools.refetch()} />}
      {current && (
        <div className={editor.section} key={fields[selected]?.rowKey}>
          <div className={mergeClasses(ui.row, editor.between)}>
            <Body1Strong>
              {stepLabels[current.kind === "tool" && isSync(current.tool) ? "sync" : current.kind]}
            </Body1Strong>
            <div className={ui.row}>
              {steps.length > 1 && (
                <>
                  <Button
                    type="button"
                    size="small"
                    aria-label="Move step up"
                    icon={<ArrowUpRegular />}
                    disabled={selected === 0}
                    onClick={() => reorder(selected - 1)}
                  />
                  <Button
                    type="button"
                    size="small"
                    aria-label="Move step down"
                    icon={<ArrowDownRegular />}
                    disabled={selected === steps.length - 1}
                    onClick={() => reorder(selected + 1)}
                  />
                </>
              )}
              {getValues("type") === "workflow" && (
                <Button
                  type="button"
                  appearance="subtle"
                  size="small"
                  icon={<DeleteRegular />}
                  onClick={() => {
                    remove(selected);
                    select(Math.max(0, selected - 1));
                  }}
                >
                  Remove step
                </Button>
              )}
            </div>
          </div>
          <FormField
            label="Step ID"
            required
            hint="Start with a letter. Use letters, numbers, _ or -. Refer to this ID in later steps."
            error={error("id")}
          >
            <Input value={current.id} maxLength={48} onChange={(_, data) => change({ id: data.value })} />
          </FormField>
          {(selected > 0 || current.when) && (
            <Checkbox
              label="Run this step only when a condition is met"
              checked={!!current.when}
              onChange={(_, data) =>
                change({
                  when: data.checked ? { path: previous.at(-1)?.id ?? "", operator: "exists" } : undefined,
                })
              }
            />
          )}
          {current.when && (
            <ConditionFields
              label="Guard output path"
              value={current.when}
              onChange={(when) => change({ when })}
              variables={variables}
              error={error("when")}
            />
          )}
          {fieldsFor(current)}
        </div>
      )}
    </div>
  );
}
