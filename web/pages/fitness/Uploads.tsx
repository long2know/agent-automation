import {
  Body1Strong,
  Button,
  Checkbox,
  Input,
  MessageBar,
  MessageBarBody,
  Textarea,
} from "@fluentui/react-components";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import type { Activity, Connection, MigrationResult } from "../../../shared/index.js";
import { api } from "../../api";
import { useAction, useSession } from "../../hooks";
import { EditorDrawer, ErrorState, Form, FormDialog, FormField, useUiStyles } from "../../ui";
import type { AccountPair } from "./accounts";
import { migrationSchema, optionalNumber, originalSchema } from "./inputs";

type Actions = { onClose: () => void; onSaved: () => void };

export function UploadOriginal({ source, onClose, onSaved }: Actions & { source: Connection }) {
  const ui = useUiStyles();
  const { timezone } = useSession().user.settings;
  const upload = useAction(
    ({ file, ...activity }: Activity & { file: File }) => api.fitness.upload(source.id, activity, file),
    [],
    "Original staged. Preview synchronization to review it before import.",
  );
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm({
    resolver: zodResolver(originalSchema(timezone)),
    disabled: upload.isPending,
  });
  return (
    <EditorDrawer title="Upload original" open busy={upload.isPending} onClose={onClose}>
      <Form
        submitLabel="Stage original"
        onCancel={onClose}
        busy={upload.isPending}
        error={upload.error}
        onSubmit={handleSubmit((data) =>
          upload.mutate(data, {
            onSuccess: () => {
              onSaved();
              onClose();
            },
          }),
        )}
      >
        <MessageBar>
          <MessageBarBody>
            This replaces any staged file for the same Strava ID on {source.name}. It does not import into
            Endurain.
            {source.config.auth === "oauth" && " OAuth supplies current metadata during sync, not the file."}
          </MessageBarBody>
        </MessageBar>
        <FormField
          required
          label="Original file"
          error={errors.file?.message}
          hint="FIT, TCX or GPX, optionally gzipped. Positionless TCX converts to FIT without adding GPS."
        >
          {(props) => (
            <input
              {...props}
              className={ui.fullWidth}
              type="file"
              accept=".fit,.tcx,.gpx,.gz,.gzip"
              {...register("file")}
            />
          )}
        </FormField>
        <FormField required label="Strava activity ID" error={errors.stravaId?.message}>
          <Input inputMode="numeric" maxLength={24} {...register("stravaId")} />
        </FormField>
        <FormField
          required
          label="Activity title"
          error={errors.title?.message}
          hint="Copied exactly; Endurain accepts up to 250 characters."
        >
          <Input maxLength={500} {...register("title")} />
        </FormField>
        <div className={ui.columns}>
          <FormField required label="Activity type" error={errors.type?.message}>
            <Input placeholder="Run" maxLength={120} {...register("type")} />
          </FormField>
          <FormField required label="Start time" hint={timezone} error={errors.start?.message}>
            <Input type="datetime-local" step={1} {...register("start")} />
          </FormField>
        </div>
        <Checkbox label="Trainer / indoor activity" {...register("trainer")} />
        <FormField
          label="Strava description"
          error={errors.description?.message}
          hint="Only official results links are copied to the Endurain description."
        >
          <Textarea
            defaultValue=""
            resize="vertical"
            rows={3}
            maxLength={20000}
            {...register("description")}
          />
        </FormField>
        <div className={ui.columns}>
          <FormField label="Distance (m)" error={errors.distance?.message}>
            <Input type="number" step="any" min={0} {...register("distance", optionalNumber)} />
          </FormField>
          <FormField label="Duration (seconds)" error={errors.duration?.message}>
            <Input type="number" step="any" min={0} {...register("duration", optionalNumber)} />
          </FormField>
          <FormField label="Elevation gain (m)" error={errors.elevation?.message}>
            <Input type="number" step="any" {...register("elevation", optionalNumber)} />
          </FormField>
        </div>
      </Form>
    </EditorDrawer>
  );
}

function Summary({ result }: { result: MigrationResult }) {
  const ui = useUiStyles();
  return (
    <div className={ui.stack} aria-live="polite">
      <Body1Strong>{result.dryRun ? "Dry run · No history saved" : "History imported"}</Body1Strong>
      <div className={ui.row}>
        <span>Processed: {result.processed}</span>
        <span>Pending: {result.pending}</span>
        <span>Ambiguous: {result.ambiguous}</span>
        <span>Duplicates skipped: {result.duplicates}</span>
      </div>
      {!!result.pending && <span>Pending imports can resume on the next sync.</span>}
      {!!result.ambiguous && (
        <MessageBar intent="warning">
          <MessageBarBody>Reconcile ambiguous activities in Sync records after import.</MessageBarBody>
        </MessageBar>
      )}
    </div>
  );
}

export function MigrateHistory({ source, destination, onClose, onSaved }: AccountPair & Actions) {
  const ui = useUiStyles();
  const form = useForm({ resolver: zodResolver(migrationSchema) });
  async function migrate(file: File, dryRun: boolean) {
    const result = await api.fitness.migrate(source.id, destination.id, dryRun, file);
    if (result.dryRun !== dryRun)
      throw new Error("Unexpected migration response. Check Sync records before retrying.");
    return result;
  }
  const preview = useAction((file: File) => migrate(file, true));
  const commit = useAction((file: File) => migrate(file, false), ["fitness", "dashboard"]);
  const busy = preview.isPending || commit.isPending;
  const result = commit.data ?? preview.data;
  return (
    <FormDialog title="Import state.json" open busy={busy} onClose={onClose}>
      <div className={ui.stack}>
        <Body1Strong>
          {source.name} → {destination.name}
        </Body1Strong>
        {result && preview.variables ? (
          <>
            <span>{preview.variables.name}</span>
            <Summary result={result} />
            {commit.error && <ErrorState error={commit.error} />}
            <div className={ui.actions}>
              <Button disabled={busy} onClick={onClose}>
                {result.dryRun ? "Cancel" : "Done"}
              </Button>
              {result.dryRun && (
                <>
                  <Button
                    disabled={busy}
                    onClick={() => {
                      form.reset();
                      preview.reset();
                      commit.reset();
                    }}
                  >
                    Choose another file
                  </Button>
                  {result.processed + result.pending + result.ambiguous > 0 && (
                    <Button
                      appearance="primary"
                      disabled={busy}
                      onClick={() => commit.mutate(preview.variables, { onSuccess: onSaved })}
                    >
                      {busy ? "Importing…" : "Confirm import"}
                    </Button>
                  )}
                </>
              )}
            </div>
          </>
        ) : (
          <Form
            submitLabel="Preview migration"
            onCancel={onClose}
            busy={busy}
            error={preview.error}
            onSubmit={form.handleSubmit(({ file }) => preview.mutate(file))}
          >
            <span>
              Validate processed IDs and pending imports before syncing. Confirmed history takes precedence
              over local discoveries. Conflicts require reconciliation. Never upload credentials or browser
              data.
            </span>
            <FormField label="state.json" required error={form.formState.errors.file?.message}>
              {(props) => (
                <input
                  {...props}
                  className={ui.fullWidth}
                  type="file"
                  accept=".json,application/json"
                  disabled={busy}
                  {...form.register("file")}
                />
              )}
            </FormField>
          </Form>
        )}
      </div>
    </FormDialog>
  );
}
