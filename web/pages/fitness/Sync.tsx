import {
  Body1Strong,
  Button,
  Checkbox,
  Input,
  makeStyles,
  Textarea,
  tokens,
} from "@fluentui/react-components";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { useNavigate } from "react-router-dom";
import { type SyncInput, syncSchema } from "../../../shared/index.js";
import { api } from "../../api";
import { useAction, useSession } from "../../hooks";
import { Form, FormField, Panel, useUiStyles } from "../../ui";
import type { AccountPair } from "./accounts";
import { optionalNumber, syncFormSchema } from "./inputs";
import { Preview } from "./Preview";

const useStyles = makeStyles({
  dates: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 14rem), 1fr))",
    gap: tokens.spacingHorizontalL,
  },
});

type Review = { input: SyncInput; revision: number };

export function Sync({ source, destination, revision }: AccountPair & { revision: number }) {
  const ui = useUiStyles();
  const styles = useStyles();
  const { user } = useSession();
  const { timezone } = user.settings;
  const navigate = useNavigate();
  const schedule = (input: SyncInput) =>
    navigate("/automations?new=sync", {
      state: { sync: { ownerId: user.id, sourceId: source.id, input } },
    });
  const preview = useAction(
    ({ input }: Review) =>
      api.runTool({ name: "fitness.previewSync", connectionId: source.id, input, dryRun: true }),
    ["executions", "dashboard"],
  );
  const form = useForm({
    resolver: zodResolver(syncFormSchema(timezone)),
    disabled: preview.isPending,
    defaultValues: {
      ...syncSchema.parse({ destinationId: destination.id }),
      after: "",
      before: "",
      include: "",
      exclude: "",
      mappings: "",
    },
  });
  const {
    register,
    formState: { errors },
  } = form;
  const incremental = form.watch("incremental");
  const values = form.getValues();
  // Only use the exact validated snapshot. Staging, migration and reconciliation invalidate the plan.
  if (preview.isSuccess && preview.variables.revision === revision) {
    return (
      <Preview
        source={source}
        destination={destination}
        input={preview.variables.input}
        executionId={preview.data.id}
        onBack={preview.reset}
        onSchedule={schedule}
      />
    );
  }
  return (
    <Panel
      title="Sync settings"
      description="Preview matching activities without importing. New activities only by default; unfinished imports can resume."
      actions={
        <Button disabled={preview.isPending} onClick={form.handleSubmit(schedule)}>
          Schedule sync
        </Button>
      }
    >
      <Form
        busy={preview.isPending}
        error={preview.error}
        submitLabel="Preview sync"
        onSubmit={form.handleSubmit((input) => preview.mutate({ input, revision }))}
      >
        <div className={styles.dates}>
          <FormField
            required
            label="Activity count"
            hint="Most recent matches, up to 10,000."
            error={errors.count?.message}
          >
            <Input
              type="number"
              min={1}
              max={10000}
              defaultValue={String(values.count)}
              {...register("count", { valueAsNumber: true })}
            />
          </FormField>
          <FormField label="Last N days" hint="Before the end time, or now." error={errors.days?.message}>
            <Input
              type="number"
              min={1}
              max={36500}
              defaultValue={values.days?.toString()}
              {...register("days", optionalNumber)}
            />
          </FormField>
          <FormField label="Start (inclusive)" hint={timezone} error={errors.after?.message}>
            <Input type="datetime-local" step={1} defaultValue={values.after} {...register("after")} />
          </FormField>
          <FormField label="End (exclusive)" hint={timezone} error={errors.before?.message}>
            <Input type="datetime-local" step={1} defaultValue={values.before} {...register("before")} />
          </FormField>
        </div>
        <div className={ui.columns}>
          <FormField
            label="Include sports"
            hint="Comma-separated. Leave empty for all types."
            error={errors.include?.message}
          >
            <Input
              placeholder="Run, Walk, Hike, Ride, Swimming"
              defaultValue={values.include}
              {...register("include")}
            />
          </FormField>
          <FormField
            label="Exclude sports"
            hint="Exclusions take precedence."
            error={errors.exclude?.message}
          >
            <Input
              placeholder="Pickleball, Tennis, Strength training"
              defaultValue={values.exclude}
              {...register("exclude")}
            />
          </FormField>
        </div>
        <div className={ui.columns}>
          <div>
            <Checkbox
              label="Incremental sync"
              defaultChecked={incremental}
              {...register("incremental", {
                onChange: (event) => {
                  if (!event.target.checked) form.resetField("overlapHours");
                },
              })}
            />
            <div className={ui.muted}>
              Resume from the latest completed activity, catching up oldest first.
            </div>
          </div>
          {incremental && (
            <FormField label="Overlap (hours)" required error={errors.overlapHours?.message}>
              <Input
                type="number"
                min={0}
                max={720}
                defaultValue={String(values.overlapHours)}
                {...register("overlapHours", { valueAsNumber: true })}
              />
            </FormField>
          )}
          <FormField
            required
            label="Archive originals (days)"
            hint="0 removes the staged original after successful import."
            error={errors.archiveDays?.message}
          >
            <Input
              type="number"
              min={0}
              max={3650}
              defaultValue={String(values.archiveDays)}
              {...register("archiveDays", { valueAsNumber: true })}
            />
          </FormField>
        </div>
        <div className={ui.columns}>
          <div className={ui.stack}>
            <Body1Strong>Metadata</Body1Strong>
            <span>
              Sync copies the exact title, keeps the source link in private notes and adds only official
              results links to the description. Existing notes and descriptions are preserved.
            </span>
            <Checkbox
              label="Update previously synchronized activities"
              defaultChecked={values.updateExisting}
              {...register("updateExisting")}
            />
          </div>
          <FormField
            label="Type mappings"
            error={errors.mappings?.message}
            hint="One exact Strava type = Endurain type per line. Overrides defaults for Walk, Hike, trainer runs, Pickleball and Tennis. Other imported types stay unchanged."
          >
            <Textarea
              resize="vertical"
              rows={3}
              placeholder="Walk = walk"
              defaultValue={values.mappings}
              {...register("mappings")}
            />
          </FormField>
        </div>
      </Form>
    </Panel>
  );
}
