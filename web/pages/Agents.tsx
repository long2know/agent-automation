import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Avatar,
  Body1Strong,
  Caption1,
  Checkbox,
  Input,
  MessageBar,
  MessageBarBody,
  makeStyles,
  mergeClasses,
  Switch,
  Textarea,
} from "@fluentui/react-components";
import {
  BookRegular,
  BotRegular,
  BrainCircuitRegular,
  ChatRegular,
  FlowRegular,
  type FluentIcon,
  HomeRegular,
  OptionsRegular,
  SearchRegular,
  SportRegular,
  ToolboxRegular,
} from "@fluentui/react-icons";
import { zodResolver } from "@hookform/resolvers/zod";
import { useId, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { Link } from "react-router-dom";
import type { Agent, AgentInput } from "../../shared/index.js";
import { api } from "../api";
import { useSession } from "../hooks";
import { Form, FormField, ModelPicker, Panel, QueryState, useUiStyles } from "../ui";
import { DefinitionPage, type EditorProps } from "./agents/DefinitionPage";
import { agentDefaults, agentEditor, agentInput, download, jsonText } from "./agents/definitions";
import { Choices, OutputSchema, useChoices } from "./agents/Fields";
import { type AgentForm, ToolPermissions } from "./agents/ToolPermissions";

const useStyles = makeStyles({
  fallback: { padding: 0, border: "none", margin: 0 },
});

const icons = new Map<string, FluentIcon>([
  ["Bot", BotRegular],
  ["Book", BookRegular],
  ["Brain", BrainCircuitRegular],
  ["Chat", ChatRegular],
  ["Flow", FlowRegular],
  ["Home", HomeRegular],
  ["Search", SearchRegular],
  ["Sport", SportRegular],
]);

function AgentIcon({ value }: { value?: string }) {
  const Icon = icons.get(value || "Bot");
  return (
    <Avatar
      size={24}
      color="brand"
      aria-hidden
      icon={Icon ? <Icon /> : <span>{Array.from(value ?? "")[0]}</span>}
    />
  );
}

function Routing({ form }: { form: AgentForm }) {
  const { user } = useSession();
  const ui = useUiStyles();
  const styles = useStyles();
  const {
    watch,
    setValue,
    clearErrors,
    formState: { errors },
  } = form;
  const [model, reasoning, useFallback, fallback, consent] = watch([
    "model",
    "reasoning",
    "useFallback",
    "fallback",
    "consent",
  ]);
  function resetConsent() {
    setValue("consent", false);
    clearErrors(["consent", "fallback"]);
  }
  return (
    <Panel
      title="Default model"
      description={`A run override takes priority. Otherwise, leave blank to inherit ${user.settings.model?.model ?? "an authorized system default"}.`}
    >
      <ModelPicker
        value={model}
        inherited={user.settings.model}
        reasoning={reasoning}
        onChange={(value) => {
          setValue("model", value);
          resetConsent();
        }}
        onReasoningChange={(value) => setValue("reasoning", value)}
      />
      <Switch
        label="Use a fallback model"
        checked={useFallback}
        onChange={(_, data) => {
          setValue("useFallback", data.checked);
          setValue("fallback", undefined);
          resetConsent();
        }}
      />
      {useFallback && (
        <fieldset className={mergeClasses(ui.stack, styles.fallback)}>
          <legend>
            <Body1Strong>Fallback model</Body1Strong>
          </legend>
          <Caption1 className={ui.muted}>
            On a retryable model failure before a response starts, the run can switch to this provider. Choose
            a model compatible with the same tools, reasoning and output settings.
          </Caption1>
          <ModelPicker
            required
            value={fallback}
            onChange={(value) => {
              setValue("fallback", value);
              resetConsent();
            }}
          />
          <Checkbox
            checked={consent}
            disabled={!fallback}
            onChange={(_, data) => {
              setValue("consent", data.checked === true);
              clearErrors("consent");
            }}
            label="I authorize sending prompts, conversation context, memory and tool results to this fallback provider."
          />
          {(errors.fallback || errors.consent) && (
            <MessageBar intent="error">
              <MessageBarBody>{errors.fallback?.message ?? errors.consent?.message}</MessageBarBody>
            </MessageBar>
          )}
        </fieldset>
      )}
    </Panel>
  );
}

function Context({ id, form }: { id?: string; form: AgentForm }) {
  const ui = useUiStyles();
  const skills = useChoices("skills", api.skills.list);
  const agents = useChoices("agents", api.agents.list);
  const {
    control,
    formState: { errors },
  } = form;
  return (
    <div className={ui.stack}>
      <QueryState query={skills}>
        {(items) => (
          <Controller
            name="skillIds"
            control={control}
            render={({ field }) => (
              <Choices
                label="Assigned skills"
                hint={
                  <>
                    All assigned skills apply unless a prompt selects specific ones with{" "}
                    <code>{"{{skill:name}}"}</code>. Disabled skills block runs.
                  </>
                }
                selected={field.value ?? []}
                onChange={field.onChange}
                limit={50}
                empty={<Link to="/skills">Create your first skill</Link>}
                error={errors.skillIds?.message}
                choices={items.map((skill) => {
                  const needs = [...skill.connectors, ...skill.tools];
                  return {
                    id: skill.id,
                    name: skill.name,
                    disabled: !skill.enabled,
                    detail: [
                      `v${skill.version}`,
                      !skill.enabled && "Disabled",
                      needs.length > 0 && `Requires ${needs.join(", ")}`,
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  };
                })}
              />
            )}
          />
        )}
      </QueryState>
      <QueryState query={agents}>
        {(items) => (
          <Controller
            name="delegates"
            control={control}
            render={({ field }) => (
              <Choices
                label="Delegates"
                hint="These agents can receive prompts through their own model providers. They share this run’s limits and cannot expand its permissions."
                selected={field.value ?? []}
                onChange={field.onChange}
                limit={20}
                empty="No other agents yet."
                error={errors.delegates?.message}
                choices={items
                  .filter((agent) => agent.id !== id)
                  .map((agent) => ({
                    id: agent.id,
                    name: agent.name,
                    disabled: !agent.enabled,
                    detail: agent.enabled ? (agent.model?.model ?? "Inherited model") : "Disabled",
                  }))}
              />
            )}
          />
        )}
      </QueryState>
      <div>
        <Controller
          name="memory"
          control={control}
          render={({ field }) => (
            <Switch
              label="Use saved memory"
              checked={field.value}
              onChange={(_, data) => field.onChange(data.checked)}
            />
          )}
        />
        <div className={ui.muted}>
          Include the 20 most recent matching entries from <Link to="/memory">Memory</Link> in model context.
        </div>
      </div>
    </div>
  );
}

const limits = [
  { name: "timeoutSeconds", label: "Maximum execution time (seconds)", min: 5, max: 86400 },
  { name: "maxTurns", label: "Maximum model turns", min: 1, max: 50 },
  { name: "maxToolCalls", label: "Maximum tool calls", min: 0, max: 100 },
  { name: "maxTokens", label: "Maximum tokens", min: 256, max: 1000000 },
] as const;

function Limits({ form }: { form: AgentForm }) {
  const ui = useUiStyles();
  const {
    register,
    control,
    formState: { errors },
  } = form;
  return (
    <div className={ui.stack}>
      <Caption1 className={ui.muted}>
        A single model turn or zero tool calls prevents tool use and delegation. Lower user and automation
        budgets still apply.
      </Caption1>
      <div className={ui.columns}>
        {limits.map(({ name, label, min, max }) => (
          <FormField key={name} label={label} required hint={`${min}–${max}`} error={errors[name]?.message}>
            <Controller
              name={name}
              control={control}
              render={({ field }) => (
                <Input
                  {...field}
                  type="number"
                  min={min}
                  max={max}
                  value={Number.isFinite(field.value) ? String(field.value) : ""}
                  onChange={(event) => field.onChange(event.target.valueAsNumber)}
                />
              )}
            />
          </FormField>
        ))}
      </div>
      <OutputSchema registration={register("outputSchema")} error={errors.outputSchema?.message} />
    </div>
  );
}

function AgentEditor({ id, initial, onSave, onCancel, busy, error }: EditorProps<AgentInput>) {
  const ui = useUiStyles();
  const iconList = useId();
  const [sections, setSections] = useState<string[]>([]);
  const form: AgentForm = useForm({
    resolver: zodResolver(agentEditor),
    defaultValues: agentDefaults(initial),
  });
  const {
    control,
    register,
    handleSubmit,
    formState: { errors },
  } = form;
  const toolCount = useWatch({ control, name: "tools", compute: (grants) => grants.length });
  return (
    <Form
      onSubmit={handleSubmit(onSave, (invalid) => {
        const open = new Set(sections);
        if (invalid.tools) open.add("tools");
        if (invalid.skillIds || invalid.delegates) open.add("context");
        if (invalid.outputSchema || limits.some(({ name }) => invalid[name])) open.add("limits");
        setSections([...open]);
      })}
      busy={busy}
      error={error}
      onCancel={onCancel}
    >
      <div className={ui.columns}>
        <FormField label="Name" required error={errors.name?.message}>
          <Controller
            name="name"
            control={control}
            render={({ field }) => <Input {...field} maxLength={120} />}
          />
        </FormField>
        <FormField label="Icon" hint="Choose a preset or enter an emoji." error={errors.icon?.message}>
          <Controller
            name="icon"
            control={control}
            render={({ field }) => (
              <Input
                {...field}
                list={iconList}
                maxLength={48}
                contentBefore={<AgentIcon value={field.value} />}
              />
            )}
          />
        </FormField>
        <datalist id={iconList}>
          {[...icons.keys()].map((icon) => (
            <option key={icon} value={icon} />
          ))}
        </datalist>
      </div>
      <Controller
        name="enabled"
        control={control}
        render={({ field }) => (
          <Switch
            label="Enabled"
            checked={field.value}
            onChange={(_, data) => field.onChange(data.checked)}
          />
        )}
      />
      <FormField label="Description" error={errors.description?.message}>
        <Textarea {...register("description")} resize="vertical" maxLength={2000} />
      </FormField>
      <FormField
        label="System instructions"
        required
        hint="Define the role and expected behavior. Never include credentials."
        error={errors.instructions?.message}
      >
        <Textarea {...register("instructions")} rows={6} resize="vertical" maxLength={32000} />
      </FormField>
      <Routing form={form} />
      <Accordion<string>
        collapsible
        multiple
        openItems={sections}
        onToggle={(_, data) => setSections(data.openItems)}
      >
        <AccordionItem value="tools">
          <AccordionHeader icon={<ToolboxRegular />}>Tool permissions ({toolCount})</AccordionHeader>
          <AccordionPanel>
            <ToolPermissions form={form} />
          </AccordionPanel>
        </AccordionItem>
        <AccordionItem value="context">
          <AccordionHeader icon={<BrainCircuitRegular />}>Skills, delegates and memory</AccordionHeader>
          <AccordionPanel>
            <Context id={id} form={form} />
          </AccordionPanel>
        </AccordionItem>
        <AccordionItem value="limits">
          <AccordionHeader icon={<OptionsRegular />}>Execution limits and output</AccordionHeader>
          <AccordionPanel>
            <Limits form={form} />
          </AccordionPanel>
        </AccordionItem>
      </Accordion>
      {Object.keys(errors).length > 0 && (
        <MessageBar intent="error">
          <MessageBarBody>Review the highlighted fields before saving.</MessageBarBody>
        </MessageBar>
      )}
    </Form>
  );
}

export default function Agents() {
  const ui = useUiStyles();
  return (
    <DefinitionPage<Agent, AgentInput>
      area="agents"
      client={api.agents}
      description="Configure reusable assistants. Try a prompt in the playground before scheduling an automation."
      config={(row) => agentInput.parse(row)}
      editor={AgentEditor}
      icon={(agent) => <AgentIcon value={agent.icon} />}
      onExport={(input) => download(input.name, "json", jsonText(input))}
      columns={[
        { key: "model", label: "Default model", value: (agent) => agent.model?.model ?? "Inherited" },
        { key: "skills", label: "Skills", value: (agent) => agent.skillIds.length, hidden: true },
        { key: "permissions", label: "Permissions", value: (agent) => agent.tools.length, hidden: true },
        { key: "memory", label: "Memory", value: (agent) => agent.memory, hidden: true },
        {
          key: "run",
          label: "Run",
          interactive: true,
          render: (agent) =>
            agent.enabled ? (
              <div className={ui.row}>
                <Link to={`/chat?agentId=${agent.id}`}>Playground</Link>
                <Link to={`/automations?new=agent&agentId=${agent.id}`}>Automate</Link>
              </div>
            ) : (
              <Caption1 className={ui.muted}>Enable to run</Caption1>
            ),
        },
      ]}
    />
  );
}
