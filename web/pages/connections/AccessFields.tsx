import { Caption1, Checkbox, Select } from "@fluentui/react-components";
import { Controller } from "react-hook-form";
import type { ManagedUser } from "../../../shared/index.js";
import { api } from "../../api";
import { usePage, useSession } from "../../hooks";
import { FormField, Grid, type GridColumn, useUiStyles } from "../../ui";
import type { EditorForm } from "./config";

function Grants({ form }: { form: EditorForm }) {
  const ui = useUiStyles();
  const { user } = useSession();
  const users = usePage(["admin", "users"], api.admin.users);
  const grants = form.watch("grants") ?? [];
  const columns: GridColumn<ManagedUser>[] = [
    {
      key: "name",
      label: "User",
      value: (person) => person.name,
      render: (person) => (
        <div>
          {person.name} {!person.enabled && "· Disabled"}
          <div>
            <Caption1 className={ui.muted}>{person.id}</Caption1>
          </div>
        </div>
      ),
    },
    {
      key: "access",
      label: "Access",
      interactive: true,
      value: (person) => grants.includes(person.id),
      render: (person) => {
        if (person.id === user.id) return "Owner";
        const granted = grants.includes(person.id);
        return (
          <Checkbox
            label="Grant access"
            aria-label={`Grant access to ${person.name} (${person.id})`}
            checked={granted}
            disabled={!granted && (!person.enabled || grants.length >= 500)}
            onChange={(_, data) =>
              form.setValue(
                "grants",
                data.checked ? [...grants, person.id] : grants.filter((id) => id !== person.id),
                { shouldDirty: true },
              )
            }
          />
        );
      },
    },
  ];

  return (
    <>
      <div aria-live="polite">
        {grants.length} of 500 grants. Only selected users can use this connection.
      </div>
      <Grid label="Users" page={users} columns={columns} />
    </>
  );
}

export function AccessFields({ form }: { form: EditorForm }) {
  const { user } = useSession();
  const kind = form.watch("kind");
  const visibility = form.watch("visibility");
  if (!user.admin || kind === "copilot" || kind === "strava") {
    return <div>Private · Only {user.name} can use this connection.</div>;
  }
  return (
    <>
      <Controller
        name="visibility"
        control={form.control}
        render={({ field }) => (
          <FormField
            label="Sharing"
            hint={
              visibility === "private"
                ? "Private connections have no grants. Saving removes existing grants."
                : "Shared and system connections require explicit grants. Users can use, not edit, the connection."
            }
          >
            <Select
              {...field}
              onChange={(_, data) => {
                if (data.value === "private") form.setValue("grants", []);
                field.onChange(data.value);
              }}
            >
              <option value="private">Private</option>
              <option value="shared">Shared</option>
              <option value="system">System-managed</option>
            </Select>
          </FormField>
        )}
      />
      {visibility !== "private" && <Grants form={form} />}
    </>
  );
}
