import { Button, Caption1, Select, Textarea } from "@fluentui/react-components";
import { AddRegular, DeleteRegular, EditRegular } from "@fluentui/react-icons";
import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { Link, useSearchParams } from "react-router-dom";
import { z } from "zod";
import { type Memory as Entry, type MemoryInput, memorySchema } from "../../shared/index.js";
import { api } from "../api";
import { useAction, usePage, useResource } from "../hooks";
import {
  ConfirmDialog,
  EditorDrawer,
  ErrorState,
  Form,
  FormField,
  Grid,
  Page,
  QueryState,
  Time,
  useUiStyles,
} from "../ui";
import { useChoices } from "./agents/Fields";

const scopeId = z
  .string()
  .transform((value) => value || undefined)
  .pipe(z.uuid().optional());
const memoryEditor = memorySchema.extend({ agentId: scopeId, automationId: scopeId });

type Names = { id: string; name: string }[];

function ScopeSelect({
  label,
  any,
  options,
  value,
  onChange,
  error,
}: {
  label: string;
  any: string;
  options: ReturnType<typeof useChoices<Names[number]>>;
  value: string;
  onChange: (value: string) => void;
  error?: string;
}) {
  return (
    <div>
      <FormField label={label} error={error}>
        <Select value={value} disabled={options.isPending} onChange={(_, data) => onChange(data.value)}>
          <option value="">{options.isPending ? "Loading…" : any}</option>
          {value && !options.data?.some((item) => item.id === value) && (
            <option value={value} disabled>
              {value}
            </option>
          )}
          {options.data?.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </Select>
      </FormField>
      {options.error && <ErrorState error={options.error} onRetry={() => options.refetch()} />}
    </div>
  );
}

function MemoryEditor({
  entry,
  onCancel,
  onSave,
  busy,
  error,
}: {
  entry?: Entry;
  onCancel: () => void;
  onSave: (data: MemoryInput) => void;
  busy: boolean;
  error: unknown;
}) {
  const ui = useUiStyles();
  const agents = useChoices("agents", api.agents.list);
  const automations = useChoices("automations", api.automations.list);
  const {
    control,
    register,
    handleSubmit,
    watch,
    formState: { errors },
  } = useForm({
    resolver: zodResolver(memoryEditor),
    defaultValues: {
      text: entry?.text ?? "",
      agentId: entry?.agentId ?? "",
      automationId: entry?.automationId ?? "",
    },
  });
  const [agentId, automationId] = watch(["agentId", "automationId"]);
  return (
    <Form onSubmit={handleSubmit(onSave)} busy={busy} error={error} onCancel={onCancel}>
      <FormField
        label="Memory"
        required
        hint="Save a fact, preference or summary. Never include passwords, tokens or authentication data."
        error={errors.text?.message}
      >
        <Textarea {...register("text")} rows={7} resize="vertical" maxLength={8000} />
      </FormField>
      <div className={ui.columns}>
        <Controller
          name="agentId"
          control={control}
          render={({ field }) => (
            <ScopeSelect
              label="Agent"
              any="All my agents"
              options={agents}
              value={field.value}
              onChange={field.onChange}
              error={errors.agentId?.message}
            />
          )}
        />
        <Controller
          name="automationId"
          control={control}
          render={({ field }) => (
            <ScopeSelect
              label="Automation"
              any="Any run, including chat"
              options={automations}
              value={field.value}
              onChange={field.onChange}
              error={errors.automationId?.message}
            />
          )}
        />
      </div>
      <Caption1 className={ui.muted} aria-live="polite">
        {agentId && automationId
          ? "Only this agent in this automation."
          : agentId
            ? "Only this agent, across chats and automations."
            : automationId
              ? "Any of your agents in this automation only."
              : "Personal memory for all your agents, including chat."}{" "}
        Only agents with memory enabled receive matching entries.
      </Caption1>
    </Form>
  );
}

export default function Memory() {
  const ui = useUiStyles();
  const [params, setParams] = useSearchParams();
  const id = params.get("id") ?? "";
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<string>();
  const page = usePage(["memory"], api.memory.list);
  const rows = page.query.data?.items ?? [];
  const agents = useChoices(
    "agents",
    api.agents.list,
    rows.some((row) => !!row.agentId),
  );
  const automations = useChoices(
    "automations",
    api.automations.list,
    rows.some((row) => !!row.automationId),
  );
  const detail = useResource(["memory", "detail", id], (signal) => api.memory.get(id, signal), {
    enabled: !!id,
  });
  const save = useAction(
    (input: MemoryInput) => (id ? api.memory.update(id, input) : api.memory.create(input)),
    ["memory"],
    "Memory saved",
  );
  const remove = useAction((id: string) => api.memory.remove(id), ["memory"], "Memory deleted");

  function close() {
    setCreating(false);
    if (id) setParams({}, { replace: true });
    save.reset();
  }
  function form(entry?: Entry) {
    return (
      <MemoryEditor
        key={id}
        entry={entry}
        busy={save.isPending}
        error={save.error}
        onCancel={close}
        onSave={(input) => save.mutate(input, { onSuccess: close })}
      />
    );
  }
  function scope(entry: Entry) {
    const agent = agents.data?.find((a) => a.id === entry.agentId)?.name;
    const automation = automations.data?.find((a) => a.id === entry.automationId)?.name;
    return (
      [
        entry.agentId && `Agent: ${agent ?? entry.agentId}`,
        entry.automationId && `Automation: ${automation ?? entry.automationId}`,
      ]
        .filter(Boolean)
        .join(" · ") || "Personal"
    );
  }
  return (
    <Page
      title="Memory"
      description="Keep explicit preferences for your agents. Memory-enabled agents can receive the 20 most recently updated entries matching a run."
      actions={
        <Button appearance="primary" icon={<AddRegular />} onClick={() => setCreating(true)}>
          New memory
        </Button>
      }
    >
      {agents.error && <ErrorState error={agents.error} onRetry={() => agents.refetch()} />}
      {automations.error && <ErrorState error={automations.error} onRetry={() => automations.refetch()} />}
      <Grid<Entry>
        label="Memory"
        page={page}
        empty="No memories yet. Add a preference or fact for your agents."
        columns={[
          {
            key: "text",
            label: "Memory",
            value: (entry) => entry.text,
            interactive: true,
            render: (entry) => (
              <Link to={`?id=${entry.id}`}>
                {entry.text.length > 160 ? `${entry.text.slice(0, 160)}…` : entry.text}
              </Link>
            ),
          },
          { key: "scope", label: "Scope", value: scope },
          {
            key: "updated",
            label: "Updated",
            value: (entry) => entry.updatedAt,
            render: (entry) => <Time value={entry.updatedAt} />,
          },
          {
            key: "actions",
            label: "Actions",
            interactive: true,
            render: (entry) => (
              <div className={ui.row}>
                <Button size="small" icon={<EditRegular />} onClick={() => setParams({ id: entry.id })}>
                  Edit
                </Button>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<DeleteRegular />}
                  onClick={() => {
                    remove.reset();
                    setDeleting(entry.id);
                  }}
                >
                  Delete
                </Button>
              </div>
            ),
          },
        ]}
      />
      {(creating || id) && (
        <EditorDrawer open title={id ? "Edit memory" : "New memory"} onClose={close} busy={save.isPending}>
          {id ? <QueryState query={detail}>{form}</QueryState> : form()}
        </EditorDrawer>
      )}
      {deleting && (
        <ConfirmDialog
          open
          title="Delete memory?"
          message="Future runs will no longer receive this entry. Deleting it won’t change past conversations or executions."
          confirmLabel="Delete"
          busy={remove.isPending}
          error={remove.error}
          onCancel={() => setDeleting(undefined)}
          onConfirm={() => remove.mutate(deleting, { onSuccess: () => setDeleting(undefined) })}
        />
      )}
    </Page>
  );
}
