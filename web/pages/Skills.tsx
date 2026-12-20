import { Button, Caption1, Input, Switch, Textarea } from "@fluentui/react-components";
import { ArrowUploadRegular, CopyRegular } from "@fluentui/react-icons";
import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { Link } from "react-router-dom";
import { z } from "zod";
import type { Skill, SkillInput } from "../../shared/index.js";
import { api } from "../api";
import { useAction, useResource } from "../hooks";
import { ErrorState, Form, FormDialog, FormField, Panel, QueryState, useUiStyles } from "../ui";
import { DefinitionPage, type EditorProps } from "./agents/DefinitionPage";
import {
  download,
  markdownImport,
  skillDefaults,
  skillEditor,
  skillInput,
  skillMarkdown,
} from "./agents/definitions";
import { Choices, JsonField, OutputSchema } from "./agents/Fields";

const importSchema = z.object({ markdown: markdownImport });
const maxFileBytes = 1024 * 1024;

function ImportSkill({ review }: { review: (input: SkillInput) => void }) {
  const [open, setOpen] = useState(false);
  const form = useForm({ resolver: zodResolver(importSchema), defaultValues: { markdown: "" } });
  const read = useAction(async (file: File) => {
    if (file.size > maxFileBytes) throw new Error("Choose a Markdown file no larger than 1 MiB.");
    return file.text();
  });
  function close() {
    form.reset();
    read.reset();
    setOpen(false);
  }
  return (
    <>
      <Button icon={<ArrowUploadRegular />} onClick={() => setOpen(true)}>
        Import skill
      </Button>
      {open && (
        <FormDialog open title="Import skill" onClose={close} busy={read.isPending}>
          <Form
            onSubmit={form.handleSubmit(({ markdown }) => {
              close();
              review(markdown);
            })}
            onCancel={close}
            busy={read.isPending}
            error={read.error}
            submitLabel="Review skill"
          >
            <FormField
              label="Markdown file"
              hint="Choose a .md file or paste its contents below. Nothing is saved until you review it."
            >
              <input
                type="file"
                aria-label="Markdown file"
                accept=".md,.markdown,text/markdown"
                disabled={read.isPending}
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  if (!file) return;
                  form.setValue("markdown", "");
                  read.mutate(file, {
                    onSuccess: (value) => form.setValue("markdown", value, { shouldValidate: true }),
                  });
                }}
              />
            </FormField>
            <FormField
              label="Markdown"
              required
              hint="Start with JSON metadata between --- lines, followed by instructions. Only declarative skill fields are accepted."
              error={form.formState.errors.markdown?.message}
            >
              <Controller
                name="markdown"
                control={form.control}
                render={({ field }) => (
                  <Textarea
                    rows={10}
                    resize="vertical"
                    disabled={read.isPending}
                    placeholder={
                      '---\n{"name":"Briefing","tools":["history.list"]}\n---\nSummarize recent runs.'
                    }
                    {...field}
                    onChange={(_, data) => {
                      if (read.error) read.reset();
                      field.onChange(data.value);
                    }}
                  />
                )}
              />
            </FormField>
          </Form>
        </FormDialog>
      )}
    </>
  );
}

function SkillEditor({ id, initial, onSave, onCancel, busy, error }: EditorProps<SkillInput>) {
  const ui = useUiStyles();
  const {
    register,
    control,
    handleSubmit,
    formState: { errors },
  } = useForm({
    resolver: zodResolver(skillEditor),
    defaultValues: skillDefaults(initial),
  });
  const tools = useResource(["tools"], api.tools);
  const connectors = useResource(["connectors"], api.connectors);
  return (
    <Form onSubmit={handleSubmit(onSave)} onCancel={onCancel} busy={busy} error={error}>
      <FormField label="Name" required error={errors.name?.message}>
        <Controller
          name="name"
          control={control}
          render={({ field }) => <Input {...field} maxLength={120} />}
        />
      </FormField>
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
        <Textarea {...register("description")} maxLength={2000} resize="vertical" />
      </FormField>
      <FormField
        label="Instructions"
        required
        hint="Markdown instructions, not executable code. Never include credentials."
        error={errors.instructions?.message}
      >
        <Textarea {...register("instructions")} rows={7} resize="vertical" maxLength={32000} />
      </FormField>
      {id && (
        <Caption1 className={ui.muted}>
          Reference by ID if names overlap: <code>{`{{skill:${id}}}`}</code>
        </Caption1>
      )}
      <Panel
        title="Requirements"
        description="A skill does not grant permissions. The agent must already have access to the selected operations."
      >
        <QueryState query={connectors}>
          {(manifests) => (
            <QueryState query={tools}>
              {(available) => {
                const catalog = [...available, ...manifests.flatMap((m) => m.tools)].filter(
                  (tool) => tool.agentAllowed !== false,
                );
                const kinds = new Set(
                  catalog.flatMap((tool) => [
                    tool.name.split(".")[0],
                    ...(tool.connectionKind ? [tool.connectionKind] : []),
                  ]),
                );
                const names = new Set(catalog.map((tool) => tool.name));
                return (
                  <>
                    <Controller
                      name="connectors"
                      control={control}
                      render={({ field }) => (
                        <Choices
                          label="Required connectors"
                          hint="At least one permitted tool from each selected connector is required."
                          choices={[...kinds].sort().map((id) => ({
                            id,
                            name: id,
                            detail: manifests.find((m) => m.id === id)?.name,
                          }))}
                          selected={field.value ?? []}
                          onChange={field.onChange}
                          limit={100}
                          empty="No connectors available."
                          error={errors.connectors?.message}
                        />
                      )}
                    />
                    <Controller
                      name="tools"
                      control={control}
                      render={({ field }) => (
                        <Choices
                          label="Required tools"
                          hint="Connection and permission settings stay with the agent."
                          choices={[...names].sort().map((name) => ({ id: name, name }))}
                          selected={field.value ?? []}
                          onChange={field.onChange}
                          limit={100}
                          empty="No tools available."
                          error={errors.tools?.message}
                        />
                      )}
                    />
                  </>
                );
              }}
            </QueryState>
          )}
        </QueryState>
      </Panel>
      <JsonField
        label="Input parameters (JSON)"
        hint="Values provided to the model with these instructions. Leave empty for none."
        registration={register("parameters")}
        error={errors.parameters?.message}
      />
      <OutputSchema registration={register("outputSchema")} error={errors.outputSchema?.message} />
    </Form>
  );
}

function Reference({ skill }: { skill: Skill }) {
  const ui = useUiStyles();
  const reference = `{{skill:${/[{}]/.test(skill.name) ? skill.id : skill.name}}}`;
  const copy = useAction(
    async () => {
      if (!navigator.clipboard) throw new Error("Clipboard unavailable. Select the reference to copy it.");
      await navigator.clipboard.writeText(reference);
    },
    [],
    "Skill reference copied",
  );
  return (
    <div className={ui.row}>
      <code>{reference}</code>
      <Button
        appearance="subtle"
        size="small"
        icon={<CopyRegular />}
        aria-label={`Copy reference for ${skill.name}`}
        onClick={() => copy.mutate()}
      />
      {copy.error && <ErrorState error={copy.error} />}
    </div>
  );
}

export default function Skills() {
  return (
    <DefinitionPage<Skill, SkillInput>
      area="skills"
      client={api.skills}
      description={
        <>
          Assign instructions in <Link to="/agents">Agents</Link>. Use <code>{"{{skill:name}}"}</code> in a
          prompt to select a specific assigned skill.
        </>
      }
      config={(row) => skillInput.parse(row)}
      editor={SkillEditor}
      importAction={(review) => <ImportSkill review={review} />}
      onExport={(input) => download(input.name, "md", skillMarkdown(input))}
      columns={[
        {
          key: "reference",
          label: "Prompt reference",
          value: (skill) => skill.name,
          interactive: true,
          render: (skill) => <Reference skill={skill} />,
        },
        {
          key: "connectors",
          label: "Connectors",
          value: (skill) => skill.connectors.join(", "),
          hidden: true,
        },
        { key: "tools", label: "Tools", value: (skill) => skill.tools.join(", "), hidden: true },
      ]}
    />
  );
}
