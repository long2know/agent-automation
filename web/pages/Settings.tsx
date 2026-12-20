import {
  Avatar,
  Badge,
  Body1Strong,
  Button,
  Caption1,
  Input,
  makeStyles,
  Select,
  Switch,
  tokens,
} from "@fluentui/react-components";
import { zodResolver } from "@hookform/resolvers/zod";
import { useId } from "react";
import { useForm } from "react-hook-form";
import { Link } from "react-router-dom";
import { type Settings as Preferences, settingsSchema } from "../../shared/index.js";
import { api } from "../api";
import { useAction, useSession } from "../hooks";
import { Form, FormField, ModelPicker, Page, Panel, StatusBadge, useUiStyles } from "../ui";
import { NumberField } from "./console/NumberField";

const useStyles = makeStyles({
  account: { overflowWrap: "anywhere", minWidth: 0 },
  times: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 9rem), 1fr))",
    gap: tokens.spacingHorizontalM,
  },
});

const timeZones = ["UTC", ...Intl.supportedValuesOf("timeZone")];
const preferences = settingsSchema.refine(
  ({ quietHours }) => !quietHours || quietHours.start !== quietHours.end,
  { path: ["quietHours", "end"], message: "Choose a different end time or turn off quiet hours." },
);

export default function Settings() {
  const { user, logoutUrl } = useSession();
  const ui = useUiStyles();
  const styles = useStyles();
  const zoneList = useId();
  const form = useForm({ resolver: zodResolver(preferences), defaultValues: user.settings });
  const { errors } = form.formState;
  const quiet = form.watch("quietHours");
  const zone = form.watch("timezone");
  const save = useAction(
    (values: Preferences) => api.updateSettings(values),
    ["session", "dashboard"],
    "Settings saved",
  );

  function setQuietHours(hours: Preferences["quietHours"]) {
    form.setValue("quietHours", hours, { shouldDirty: true, shouldValidate: true });
  }

  return (
    <Page title="Settings" description="Manage your preferences for this account.">
      <Panel
        title="Profile"
        description="Authentik manages your identity and role."
        actions={
          logoutUrl && (
            <Button as="a" href={logoutUrl}>
              Sign out
            </Button>
          )
        }
      >
        <div className={ui.row}>
          <Avatar size={48} name={user.name} color="brand" />
          <div className={styles.account}>
            <div className={ui.row}>
              <Body1Strong>{user.name}</Body1Strong>
              <Badge appearance="tint">{user.admin ? "Administrator" : "Member"}</Badge>
              <StatusBadge status={user.enabled ? "enabled" : "disabled"} />
            </div>
            <Caption1 className={ui.muted}>User ID: {user.id}</Caption1>
          </div>
        </div>
      </Panel>
      <Form
        submitLabel="Save settings"
        busy={save.isPending}
        error={save.error}
        onSubmit={form.handleSubmit((data) =>
          save.mutate(data, { onSuccess: (updated) => form.reset(updated.settings) }),
        )}
      >
        <div className={ui.columns}>
          <Panel title="Appearance and time">
            <FormField label="Theme" error={errors.theme?.message}>
              <Select {...form.register("theme")} disabled={save.isPending}>
                <option value="system">System</option>
                <option value="light">Light</option>
                <option value="dark">Dark</option>
              </Select>
            </FormField>
            <FormField
              label="Time zone"
              required
              hint="Use an IANA time zone for dates, daily totals and quiet hours. Existing schedules keep their time zones."
              error={errors.timezone?.message}
            >
              <Input
                {...form.register("timezone")}
                aria-label="Time zone"
                value={zone}
                list={zoneList}
                maxLength={100}
                autoComplete="off"
                disabled={save.isPending}
              />
            </FormField>
            <datalist id={zoneList}>
              {timeZones.map((timeZone) => (
                <option key={timeZone} value={timeZone} />
              ))}
            </datalist>
          </Panel>
          <Panel
            title="Quiet hours"
            description="Delay routine notifications until quiet hours end. Urgent requests can still arrive."
            actions={<Link to="/notifications">Inbox</Link>}
          >
            <Switch
              label="Enable quiet hours"
              checked={!!quiet}
              disabled={save.isPending}
              onChange={(_, { checked }) =>
                setQuietHours(
                  checked ? (user.settings.quietHours ?? { start: "22:00", end: "07:00" }) : undefined,
                )
              }
            />
            {quiet && (
              <>
                <div className={styles.times}>
                  <FormField
                    label="Start time"
                    required
                    error={errors.quietHours?.start && "Enter a start time."}
                  >
                    <Input
                      type="time"
                      value={quiet.start}
                      disabled={save.isPending}
                      onChange={(_, { value }) => setQuietHours({ ...quiet, start: value })}
                    />
                  </FormField>
                  <FormField
                    label="End time"
                    required
                    error={
                      errors.quietHours?.end &&
                      (quiet.end ? errors.quietHours.end.message : "Enter an end time.")
                    }
                  >
                    <Input
                      type="time"
                      value={quiet.end}
                      disabled={save.isPending}
                      onChange={(_, { value }) => setQuietHours({ ...quiet, end: value })}
                    />
                  </FormField>
                </div>
                <Caption1 className={ui.muted}>
                  {quiet.start > quiet.end ? "Ends the following day" : "Daily"} · {zone}
                </Caption1>
              </>
            )}
          </Panel>
        </div>
        <Panel
          title="Default model and budget"
          description="Job and agent choices take priority. Leave the provider unset to inherit an authorized system default."
          actions={<Link to="/providers">AI providers</Link>}
        >
          <ModelPicker
            value={form.watch("model")}
            onChange={(model) => form.setValue("model", model, { shouldDirty: true, shouldValidate: true })}
            disabled={save.isPending}
          />
          <NumberField
            control={form.control}
            name="tokenLimit"
            label="Token budget per execution"
            min={256}
            max={10_000_000}
            disabled={save.isPending}
          />
          <Caption1 className={ui.muted}>Lower job and agent limits still apply.</Caption1>
        </Panel>
      </Form>
    </Page>
  );
}
