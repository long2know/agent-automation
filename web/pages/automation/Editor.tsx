import {
  Body1Strong,
  Button,
  Caption1,
  Input,
  MessageBar,
  MessageBarBody,
  makeStyles,
  Switch,
  Tab,
  TabList,
  Textarea,
  tokens,
} from "@fluentui/react-components";
import {
  AlertRegular,
  ArrowSyncRegular,
  ArrowUploadRegular,
  BotRegular,
  CalendarClockRegular,
  FlowRegular,
  type FluentIcon,
  HeartPulseRegular,
  PlugConnectedRegular,
  PulseRegular,
  SendRegular,
} from "@fluentui/react-icons";
import { zodResolver } from "@hookform/resolvers/zod";
import { useId, useState } from "react";
import { Controller, FormProvider, useForm, useFormContext } from "react-hook-form";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import {
  type Automation,
  type AutomationInput,
  type NotificationPolicy,
  triggerSchema,
} from "../../../shared/index.js";
import { api } from "../../api";
import { useAction, useResource, useSession } from "../../hooks";
import {
  ConfirmDialog,
  EditorDrawer,
  ErrorState,
  Form,
  FormField,
  Loading,
  StatusBadge,
  useUiStyles,
} from "../../ui";
import { Actions } from "./Actions";
import {
  asDraft,
  configuration,
  type Draft,
  isRecord,
  jsonText,
  newDraft,
  type Starter,
  scheduleHandoff,
  starters,
  typeLabels,
} from "./definitions";
import { Choice, ConnectionField, TemplateField, useEditorStyles } from "./Fields";
import { describeTrigger, Schedule } from "./Schedule";
import { Steps } from "./Steps";
import { editorSchema, triggerProblem } from "./validation";
import { notificationVariables } from "./variables";

const useStyles = makeStyles({
  starter: {
    justifyContent: "flex-start",
    textAlign: "left",
    padding: tokens.spacingHorizontalL,
    gap: tokens.spacingHorizontalM,
  },
  icon: { color: tokens.colorBrandForeground1, fontSize: tokens.fontSizeBase600 },
  tabs: { flexWrap: "wrap", borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}` },
});

const templates: [Starter, string, string, FluentIcon][] = [
  ["sync", "Synchronize data", "Strava to Endurain · nightly at 11 PM", ArrowSyncRegular],
  ["agent", "Run an AI agent", "A prompt, model and agent profile", BotRegular],
  ["workflow", "Create a workflow", "Combine ordered steps and conditions", FlowRegular],
  ["monitor", "Monitor a condition", "Report changes to another job’s status", PulseRegular],
  ["notification", "Send a notification", "Schedule an in-app or webhook message", SendRegular],
  ["health", "Check connection health", "Watch for failures and recovery", HeartPulseRegular],
  ["tool", "Run a connector", "Choose a native or enabled MCP tool", PlugConnectedRegular],
  ["import", "Import historical data", "Backfill supplied activity files", ArrowUploadRegular],
  ["review", "Nightly fitness review", "Sync exports, summarize and notify", CalendarClockRegular],
];

function Guide({ choose }: { choose: (kind: Starter) => void }) {
  const ui = useUiStyles();
  const styles = useStyles();
  return (
    <div className={ui.stack}>
      <Body1Strong>What would you like to automate?</Body1Strong>
      <div className={ui.columns}>
        {templates.map(([kind, title, description, Icon]) => (
          <Button
            key={kind}
            className={styles.starter}
            aria-label={title}
            onClick={() => choose(kind)}
            icon={<Icon className={styles.icon} />}
          >
            <span>
              <Body1Strong block>{title}</Body1Strong>
              <Caption1 className={ui.muted}>{description}</Caption1>
            </span>
          </Button>
        ))}
      </div>
    </div>
  );
}

function Delivery({
  value,
  onChange,
}: {
  value: NotificationPolicy;
  onChange: (value: NotificationPolicy) => void;
}) {
  const ui = useUiStyles();
  const { quietHours, timezone } = useSession().user.settings;
  return (
    <div className={ui.stack}>
      <Choice
        label="Notify on completion"
        value={value.policy}
        choices={[
          ["always", "Always"],
          ["success", "On success"],
          ["failure", "On failure"],
          ["state", "On state change"],
          ["changed", "Only when records change"],
          ["actionable", "Only when actionable"],
          ["summary", "Agent-generated summary"],
          ["never", "Never"],
        ]}
        onChange={(policy) => onChange(policy === "never" ? { policy } : { ...value, policy })}
        hint={
          value.policy === "actionable"
            ? "Includes synchronized activities, authorization issues and actionable failures. Silent when there is nothing new."
            : value.policy === "summary"
              ? "Uses the last agent response or its summary field. No message without a summary."
              : "Explicit notification steps are independent of the completion policy."
        }
      />
      {value.policy !== "never" && (
        <>
          <ConnectionField
            label="Notification channel"
            kind="webhook"
            optional="In-app only"
            value={value.channelId}
            onChange={(channelId) => onChange({ ...value, channelId: channelId || undefined })}
          />
          {value.channelId && (
            <MessageBar intent="warning">
              <MessageBarBody>
                This webhook can receive private run details. Only use an approved destination.
              </MessageBarBody>
            </MessageBar>
          )}
          <TemplateField
            label="Message template"
            optional
            maxLength={4000}
            variables={notificationVariables}
            value={value.template}
            placeholder="{{name}} · {{status}} — {{summary}}"
            onChange={(template) => onChange({ ...value, template: template || undefined })}
            hint="Leave blank for the built-in message. Only the listed completion variables are substituted."
          />
        </>
      )}
      <div className={ui.row}>
        <AlertRegular aria-hidden />
        {quietHours
          ? `Quiet hours: ${quietHours.start}–${quietHours.end} (${timezone})`
          : "No quiet hours set."}
        <Link to="/settings" target="_blank" rel="noreferrer">
          Settings
        </Link>
        <Link to="/notifications" target="_blank" rel="noreferrer">
          Delivery history
        </Link>
      </div>
    </div>
  );
}

const limits = [
  ["priority", "Priority", -10, 10],
  ["retryLimit", "Retry limit", 0, 10],
  ["timeoutSeconds", "Timeout (seconds)", 5, 86400],
  ["approvalSeconds", "Approval expiry (seconds)", 60, 604800],
  ["maxTokens", "AI token budget", 256, 10000000],
] as const;

function Limits() {
  const styles = useEditorStyles();
  const {
    control,
    formState: { errors },
  } = useFormContext<Draft, unknown, AutomationInput>();
  return (
    <>
      <div className={styles.fields}>
        {limits.map(([key, label, min, max]) => (
          <Controller
            key={key}
            control={control}
            name={key}
            render={({ field }) => (
              <FormField label={label} required hint={`${min} to ${max}`} error={errors[key]?.message}>
                <Input
                  {...field}
                  type="number"
                  min={min}
                  max={max}
                  value={Number.isFinite(field.value) ? String(field.value) : ""}
                  onChange={(event) => field.onChange(event.currentTarget.valueAsNumber)}
                />
              </FormField>
            )}
          />
        ))}
      </div>
      <Caption1>
        Higher priority runs are picked first. Runs of this automation cannot overlap. Retries apply only to
        transient failures.
      </Caption1>
    </>
  );
}

const tabs = ["Steps", "Schedule", "Notifications", "Limits"] as const;
type TabName = (typeof tabs)[number];
type Problem = { path: string; message: string };

function problems(errors: unknown, path = ""): Problem[] {
  if (isRecord(errors) && typeof errors.message === "string") return [{ path, message: errors.message }];
  if (!errors || typeof errors !== "object") return [];
  return Object.entries(errors).flatMap(([key, child]) =>
    key === "ref" ? [] : problems(child, path ? `${path}.${key}` : key),
  );
}

function EditForm({
  initial,
  job,
  close,
  title,
}: {
  initial: Draft;
  job?: Automation;
  close: () => void;
  title: string;
}) {
  const ui = useUiStyles();
  const styles = useStyles();
  const tabId = useId();
  const [tab, setTab] = useState<TabName>("Steps");
  const [selected, select] = useState(0);
  const [discard, setDiscard] = useState(false);
  const [revision] = useState(job?.updatedAt);
  const form = useForm<Draft, unknown, AutomationInput>({
    defaultValues: initial,
    resolver: zodResolver(editorSchema),
  });
  const {
    register,
    control,
    formState: { errors, isDirty },
  } = form;
  const [enabled, type, trigger] = form.watch(["enabled", "type", "trigger"]);
  const issues = problems(errors);
  const save = useAction(
    async (input: AutomationInput) => {
      if (!job) return api.automations.create(input);
      const current = await api.automations.get(job.id);
      if (current.updatedAt !== revision)
        throw new Error("This automation changed. Reopen it to review the current configuration.");
      return api.automations.update(job.id, input);
    },
    ["automations", "dashboard", "search"],
    "Automation saved",
  );

  function reveal(path: string) {
    const [field, index] = path.split(".");
    if (field === "steps" && Number.isInteger(Number(index))) select(Number(index));
    setTab(
      field === "trigger"
        ? "Schedule"
        : field === "notification"
          ? "Notifications"
          : limits.some(([name]) => name === field)
            ? "Limits"
            : "Steps",
    );
  }

  const cancel = () => (isDirty ? setDiscard(true) : close());
  return (
    <EditorDrawer open title={title} onClose={cancel} busy={save.isPending}>
      <FormProvider {...form}>
        <Form
          busy={save.isPending}
          error={save.error}
          onCancel={cancel}
          submitLabel={type === "workflow" ? "Save workflow" : "Save automation"}
          onSubmit={form.handleSubmit(
            (data) => save.mutate(data, { onSuccess: close }),
            (invalid) => reveal(problems(invalid)[0]?.path ?? ""),
          )}
        >
          {job && <Actions job={job} editor disabled={isDirty || save.isPending} />}
          <FormField label="Name" required error={errors.name?.message}>
            <Input maxLength={120} defaultValue={initial.name} {...register("name")} />
          </FormField>
          <FormField label="Description" error={errors.description?.message}>
            <Textarea
              rows={2}
              resize="vertical"
              maxLength={2000}
              defaultValue={initial.description}
              {...register("description")}
            />
          </FormField>
          <div className={ui.row}>
            <StatusBadge status={type} label={typeLabels[type]} />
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
            {!enabled && <Caption1>Paused · Manual runs are still available.</Caption1>}
            {tab !== "Schedule" && !triggerProblem(trigger) && triggerSchema.safeParse(trigger).success && (
              <Caption1 className={ui.muted}>
                {describeTrigger(trigger)}
                {(trigger.cron || trigger.at) && ` · ${trigger.timezone}`}
              </Caption1>
            )}
          </div>
          {type === "import" && (
            <MessageBar>
              <MessageBarBody>
                Backfill from existing files using the date range and activity limit. For migration of prior
                sync records, use{" "}
                <Link to="/fitness" target="_blank" rel="noreferrer">
                  Fitness
                </Link>
                .
              </MessageBarBody>
            </MessageBar>
          )}
          <TabList
            className={styles.tabs}
            aria-label="Automation editor"
            selectedValue={tab}
            onTabSelect={(_, data) => setTab(tabs.find((item) => item === data.value) ?? "Steps")}
          >
            {tabs.map((item) => (
              <Tab key={item} value={item} id={`${tabId}-${item}`}>
                {item}
              </Tab>
            ))}
          </TabList>
          <div className={ui.stack} role="tabpanel" aria-labelledby={`${tabId}-${tab}`}>
            {tab === "Steps" && (
              <Steps
                selected={selected}
                select={select}
                jobId={job?.id}
                errorAt={(path) =>
                  issues.find((issue) => issue.path === path || issue.path.startsWith(`${path}.`))?.message
                }
              />
            )}
            {tab === "Schedule" && (
              <Controller
                name="trigger"
                control={control}
                render={({ field }) => (
                  <Schedule value={field.value} onChange={field.onChange} jobId={job?.id} paused={!enabled} />
                )}
              />
            )}
            {tab === "Notifications" && (
              <Controller
                name="notification"
                control={control}
                render={({ field }) => <Delivery value={field.value} onChange={field.onChange} />}
              />
            )}
            {tab === "Limits" && <Limits />}
          </div>
          {issues.length > 0 && (
            <MessageBar intent="error">
              <MessageBarBody>
                <div className={ui.stack}>
                  {issues.slice(0, 5).map(({ path, message }) => {
                    const [area, step] = path.split(".");
                    const label =
                      area === "steps" && Number.isInteger(Number(step)) ? `Step ${Number(step) + 1}` : area;
                    return (
                      <div key={path}>
                        <Button type="button" size="small" appearance="subtle" onClick={() => reveal(path)}>
                          {label}
                        </Button>{" "}
                        {message}
                      </div>
                    );
                  })}
                </div>
              </MessageBarBody>
            </MessageBar>
          )}
        </Form>
      </FormProvider>
      <ConfirmDialog
        open={discard}
        title="Discard changes?"
        message="Unsaved edits will be lost."
        confirmLabel="Discard"
        onConfirm={close}
        onCancel={() => setDiscard(false)}
      />
    </EditorDrawer>
  );
}

export function Editor() {
  const [params, setParams] = useSearchParams();
  const state: unknown = useLocation().state;
  const { user } = useSession();
  const copy = params.get("copy");
  const id = params.get("id") || copy;
  const source = useResource(
    ["automations", "detail", id],
    (signal) => api.automations.get(id ?? "", signal),
    { enabled: !!id },
  );
  const close = () => setParams({}, { replace: true });
  if (id) {
    const title = copy ? "Duplicate automation" : "Edit automation";
    if (!source.data)
      return (
        <EditorDrawer open title={title} onClose={close}>
          {source.error ? <ErrorState error={source.error} onRetry={() => source.refetch()} /> : <Loading />}
        </EditorDrawer>
      );
    const draft = asDraft(configuration(source.data));
    if (copy) {
      draft.name = `${draft.name.slice(0, 113)} (copy)`;
      draft.enabled = false;
    }
    return <EditForm title={title} job={copy ? undefined : source.data} initial={draft} close={close} />;
  }
  if (!params.has("new")) return null;
  const starter = starters.safeParse(params.get("new"));
  if (!starter.success)
    return (
      <EditorDrawer open title="New automation" onClose={close}>
        <Guide choose={(kind) => setParams({ new: kind }, { replace: true })} />
      </EditorDrawer>
    );
  const draft = newDraft(starter.data, user.settings, params);
  if (starter.data === "sync" && isRecord(state) && "sync" in state) {
    const handoff = scheduleHandoff.safeParse(state.sync);
    const step = draft.steps[0];
    if (!handoff.success || handoff.data.ownerId !== user.id || step.kind !== "tool") {
      return (
        <EditorDrawer open title="Schedule sync" onClose={close}>
          <ErrorState
            error={new Error("These sync settings are unavailable. Review the accounts in Fitness again.")}
          />
        </EditorDrawer>
      );
    }
    step.connectionId = handoff.data.sourceId;
    step.input = jsonText(handoff.data.input);
  }
  return <EditForm title={`New ${typeLabels[draft.type].toLowerCase()}`} initial={draft} close={close} />;
}
