import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { Link } from "react-router-dom";
import { type Platform, platformSchema } from "../../../shared/index.js";
import { api } from "../../api";
import { useAction, useResource } from "../../hooks";
import { ConfirmDialog, Form, ModelPicker, Panel, QueryState, useUiStyles } from "../../ui";
import { NumberField } from "./NumberField";

const retention = [
  { name: "executionDays", label: "Executions and notifications (days)" },
  { name: "conversationDays", label: "Conversations (days)" },
  { name: "artifactDays", label: "Temporary artifacts (days)" },
] as const;

function PlatformForm({ current }: { current: Platform }) {
  const ui = useUiStyles();
  const form = useForm({ defaultValues: current, resolver: zodResolver(platformSchema) });
  const [reduction, setReduction] = useState<Platform>();
  const save = useAction(
    (data: Platform) => api.admin.saveSettings(data),
    ["admin"],
    "Platform settings saved",
  );

  function submit(data: Platform) {
    save.mutate(data, {
      onSuccess: (updated) => {
        form.reset(updated);
        setReduction(undefined);
      },
    });
  }

  return (
    <Form
      submitLabel="Save platform settings"
      busy={save.isPending}
      error={reduction ? undefined : save.error}
      onSubmit={form.handleSubmit((data) => {
        save.reset();
        if (retention.some(({ name }) => data[name] < current[name])) setReduction(data);
        else submit(data);
      })}
    >
      <div className={ui.columns}>
        <Panel title="Execution limits" description="Additional jobs wait for a slot to become available.">
          <NumberField
            control={form.control}
            name="concurrency"
            label="Concurrent executions per user"
            min={1}
            max={16}
            disabled={save.isPending}
          />
        </Panel>
        <Panel
          title="System default model"
          description="Select a system provider you manage. Only users with an explicit grant can use it. Leave the provider unset to remove the default."
          actions={<Link to="/providers">AI providers</Link>}
        >
          <ModelPicker
            system
            value={form.watch("model")}
            onChange={(model) => form.setValue("model", model, { shouldDirty: true, shouldValidate: true })}
            disabled={save.isPending}
          />
        </Panel>
      </div>
      <Panel title="Retention" description="Workers periodically remove older records and expired files.">
        <div className={ui.columns}>
          {retention.map(({ name, label }) => (
            <NumberField
              key={name}
              control={form.control}
              name={name}
              label={label}
              min={1}
              max={3650}
              disabled={save.isPending}
            />
          ))}
        </div>
      </Panel>
      {reduction && (
        <ConfirmDialog
          open
          title="Shorten retention?"
          message={
            <>
              The next cleanup may permanently delete older data for all users.
              <ul>
                {retention.map(
                  ({ name, label }) =>
                    reduction[name] < current[name] && (
                      <li key={name}>
                        {label}: {current[name]} → {reduction[name]}
                      </li>
                    ),
                )}
              </ul>
            </>
          }
          confirmLabel="Save and shorten retention"
          busy={save.isPending}
          error={save.error}
          onCancel={() => {
            save.reset();
            setReduction(undefined);
          }}
          onConfirm={() => submit(reduction)}
        />
      )}
    </Form>
  );
}

export function PlatformSettings() {
  const query = useResource(["admin", "settings"], api.admin.settings);
  return <QueryState query={query}>{(data) => <PlatformForm current={data} />}</QueryState>;
}
