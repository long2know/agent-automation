import {
  Input,
  MessageBar,
  MessageBarBody,
  makeStyles,
  mergeClasses,
  Select,
} from "@fluentui/react-components";
import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect, useRef, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import type { Connection, ConnectionInput, ConnectionKind } from "../../../shared/index.js";
import { api } from "../../api";
import { useSession } from "../../hooks";
import { EditorDrawer, Form, FormField, useUiStyles } from "../../ui";
import { AccessFields } from "./AccessFields";
import { AzureDeployments } from "./AzureDeployments";
import {
  authentication,
  canKeepSecrets,
  type EditorForm,
  editorSchema,
  initialValues,
  methods,
  privatePath,
  secretFields,
  services,
} from "./config";

const useStyles = makeStyles({
  fields: { border: "none", margin: 0, padding: 0, minInlineSize: 0 },
});

type FieldProps = { form: EditorForm; connection?: Connection };

function ServiceAddress({ form, connection }: FieldProps) {
  const kind = form.watch("kind");
  const hidden = privatePath(kind);
  const locked = !!connection && !(hidden && connection.status === "disconnected");
  const hint = locked
    ? hidden
      ? "Only the origin is shown. Saving preserves the encrypted path. Use a new connection to change it."
      : "Use a new connection to change the service URL."
    : hidden && connection
      ? `Re-enter the full URL, including the path, at ${connection.config.endpoint}. Disconnect removed the encrypted path.`
      : `Use an operator-approved HTTPS origin without credentials, query or fragment. ${
          hidden
            ? "Include the full path. It is encrypted and never displayed again."
            : "Enter the server origin only."
        }`;

  return (
    <FormField
      label={locked && hidden ? "Service origin" : "Service URL"}
      required
      hint={hint}
      error={form.formState.errors.config?.endpoint?.message}
    >
      <Input
        {...form.register("config.endpoint")}
        defaultValue={form.getValues("config.endpoint")}
        type={hidden && !locked ? "password" : "url"}
        autoComplete={hidden && !locked ? "new-password" : "off"}
        readOnly={locked}
        maxLength={2048}
        placeholder="https://"
        spellCheck={false}
      />
    </FormField>
  );
}

function Authentication({ form, connection }: FieldProps) {
  const { stravaEnabled } = useSession();
  const ui = useUiStyles();
  const kind = form.watch("kind");
  const auth = form.watch("config.auth");
  const fields = secretFields(kind, auth);
  const keep = canKeepSecrets(connection, auth);
  const fitness = kind === "strava" || kind === "endurain";
  const fixed = fitness && !!connection;
  return (
    <>
      {kind !== "copilot" && (
        <Controller
          name="config.auth"
          control={form.control}
          render={({ field }) => (
            <FormField
              label="Authentication"
              hint={fixed ? "A different fitness account or method requires a new connection." : undefined}
              error={form.formState.errors.config?.auth?.message}
            >
              <Select
                {...field}
                disabled={fixed}
                onChange={(_, data) => {
                  form.unregister("credentials");
                  if (kind === "strava") form.unregister("config.accountId");
                  field.onChange(data.value);
                }}
              >
                {authentication[kind].map((method) => (
                  <option key={method} value={method} disabled={method === "oauth" && !stravaEnabled}>
                    {methods[method]}
                  </option>
                ))}
              </Select>
            </FormField>
          )}
        />
      )}
      {(kind === "endurain" || auth === "export") && (
        <FormField
          label="Account ID"
          required
          hint={`Use a stable, non-secret ${kind === "strava" ? "source" : "destination"} account identifier. This cannot be changed later.`}
          error={form.formState.errors.config?.accountId?.message}
        >
          <Input
            {...form.register("config.accountId")}
            defaultValue={form.getValues("config.accountId")}
            readOnly={fixed}
            maxLength={120}
          />
        </FormField>
      )}
      {auth === "none" && connection?.config.auth === "bearer" && (
        <MessageBar intent="warning">
          <MessageBarBody>Saving without authentication removes the stored token.</MessageBarBody>
        </MessageBar>
      )}
      {fields.length > 0 && (
        <>
          <div className={ui.muted}>
            Credentials are write-only.{" "}
            {keep
              ? "Leave all credential fields blank to keep the current credentials, or replace them together."
              : "Enter the values without an authorization prefix."}
          </div>
          {fields.map(({ key, label }) => (
            <FormField
              key={`${auth}-${key}`}
              label={label}
              required={!keep}
              error={form.formState.errors.credentials?.[key]?.message}
            >
              <Input
                {...form.register(`credentials.${key}`)}
                type="password"
                autoComplete="new-password"
                maxLength={16384}
                spellCheck={false}
              />
            </FormField>
          ))}
        </>
      )}
    </>
  );
}

function guidance(kind: ConnectionKind, stravaEnabled: boolean) {
  switch (kind) {
    case "strava":
      return `${
        stravaEnabled
          ? "OAuth provides discovery and metadata only, not original files or AI access."
          : "Strava OAuth is disabled on this server. Use your own exports."
      } Upload original activity files in Fitness.`;
    case "endurain":
      return "Use the Endurain account with permission to read, upload and update activities.";
    case "copilot":
      return "Use GitHub device authorization with your own Copilot entitlement. Your plan and organization policy determine available models.";
    case "mcp":
      return "Use a remote Streamable HTTP server. Save it first, then discover and enable individual tools.";
    case "webhook":
      return "Notifications send a JSON message by POST. The connection test uses HEAD without sending a notification.";
    case "azure":
      return "Use an Azure OpenAI resource with API key or Microsoft Entra authentication.";
  }
}

interface Props {
  kind: ConnectionKind;
  connection?: Connection;
  onClose: () => void;
  onSaved: (connection: Connection, authorize: boolean) => void;
}

export function ConnectionEditor({ kind, connection, onClose, onSaved }: Props) {
  const ui = useUiStyles();
  const styles = useStyles();
  const { stravaEnabled, copilotEnabled } = useSession();
  const form = useForm({
    resolver: zodResolver(editorSchema(connection)),
    defaultValues: initialValues(kind, connection),
  });
  const [error, setError] = useState<unknown>();
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  const { isSubmitting, errors } = form.formState;
  const auth = form.watch("config.auth");
  const reconnect = connection?.status === "disconnected";
  const authorize = (!connection || reconnect) && (auth === "device" || auth === "oauth");
  const unavailable = kind === "copilot" ? !copilotEnabled : auth === "oauth" && !stravaEnabled;
  const action = reconnect ? "Reconnect" : connection ? "Edit" : "Add";

  async function save(input: ConnectionInput) {
    setError(undefined);
    const controller = new AbortController();
    request.current = controller;
    let saved: Connection;
    try {
      // Credentials and private URL paths must never become mutation variables or cached data.
      saved = connection
        ? await api.connections.update(connection.id, input, controller.signal)
        : await api.connections.create(input, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) setError(error);
      return;
    }
    if (!controller.signal.aborted) {
      form.reset(initialValues(kind, saved));
      onSaved(saved, authorize);
    }
  }

  return (
    <EditorDrawer open title={`${action} ${services[kind]}`} busy={isSubmitting} onClose={onClose}>
      {unavailable ? (
        <MessageBar intent="warning">
          <MessageBarBody>
            {kind === "copilot"
              ? "Ask the operator to configure a GitHub App with device flow and expiring user access tokens."
              : "Strava OAuth is disabled. Create a new connection for user-supplied exports."}
          </MessageBarBody>
        </MessageBar>
      ) : (
        <Form
          onSubmit={form.handleSubmit(save)}
          submitLabel={authorize ? "Save and authorize" : reconnect ? "Reconnect" : "Save"}
          onCancel={onClose}
          busy={isSubmitting}
          error={error}
        >
          <fieldset
            className={mergeClasses(ui.stack, styles.fields)}
            disabled={isSubmitting}
            onKeyDownCapture={(event) => {
              if (
                event.key === "Enter" &&
                event.target instanceof HTMLInputElement &&
                event.target.type === "search"
              ) {
                event.preventDefault();
              }
            }}
          >
            <div className={ui.muted}>{guidance(kind, stravaEnabled)}</div>
            <FormField label="Friendly name" required error={errors.name?.message}>
              <Input
                {...form.register("name")}
                defaultValue={form.getValues("name")}
                maxLength={120}
                autoComplete="off"
              />
            </FormField>
            {kind !== "copilot" && kind !== "strava" && (
              <ServiceAddress form={form} connection={connection} />
            )}
            <Authentication form={form} connection={connection} />
            {kind === "azure" && <AzureDeployments form={form} />}
            <AccessFields form={form} />
          </fieldset>
        </Form>
      )}
    </EditorDrawer>
  );
}
