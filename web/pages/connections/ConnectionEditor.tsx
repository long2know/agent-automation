import {
  Input,
  Link,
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
  endurainKeySettings,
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
      : `Use HTTPS without embedded credentials, a query or a fragment. ${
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
  const { stravaEnabled, stravaWebEnabled } = useSession();
  const ui = useUiStyles();
  const kind = form.watch("kind");
  const auth = form.watch("config.auth");
  const fields = secretFields(kind, auth);
  const keep = canKeepSecrets(connection, auth);
  const fitness = kind === "strava" || kind === "endurain";
  const fixed = fitness && !!connection;
  const keySettings =
    kind === "endurain" && auth === "key" ? endurainKeySettings(form.watch("config.endpoint")) : undefined;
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
                  <option
                    key={method}
                    value={method}
                    disabled={
                      (method === "oauth" && !stravaEnabled) || (method === "web" && !stravaWebEnabled)
                    }
                  >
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
      {keySettings && (
        <div>
          <Link href={keySettings} target="_blank" rel="noopener noreferrer">
            Open Endurain security settings
          </Link>{" "}
          and create an API key with activities:read, activities:upload and activities:write.
        </div>
      )}
      {fields.length > 0 && (
        <>
          <div className={ui.muted}>
            Credentials are write-only.{" "}
            {keep
              ? "Leave all credential fields blank to keep the current credentials, or replace them together."
              : auth === "web"
                ? "Use the email and password you enter on the Strava website."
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
                type={key === "email" ? "email" : "password"}
                autoComplete={key === "email" ? "off" : "new-password"}
                maxLength={key === "email" ? 254 : key === "password" ? 1024 : 16384}
                spellCheck={false}
              />
            </FormField>
          ))}
        </>
      )}
    </>
  );
}

function guidance(kind: ConnectionKind, stravaEnabled: boolean, auth: ConnectionInput["config"]["auth"]) {
  switch (kind) {
    case "strava":
      if (auth === "web")
        return "The worker signs in to Strava, reads your training log and downloads available originals. No Strava API app is required.";
      if (auth === "oauth")
        return "Sign in on Strava and allow access to your activities. Scheduled jobs renew access automatically. Strava supplies metadata, not original files or data for AI workflows.";
      return stravaEnabled
        ? "Use your own exports, or select Sign in with Strava for automatic activity discovery."
        : "Use your own Strava exports without registering an app. Upload original recordings in Fitness.";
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
  onSaved: (connection: Connection, authorize: boolean, testError?: unknown) => void;
}

export function ConnectionEditor({ kind, connection, onClose, onSaved }: Props) {
  const ui = useUiStyles();
  const styles = useStyles();
  const { stravaEnabled, stravaWebEnabled, stravaWebTestTimeoutSeconds, copilotEnabled, user } = useSession();
  const form = useForm({
    resolver: zodResolver(editorSchema(connection)),
    defaultValues: initialValues(kind, connection, stravaEnabled, stravaWebEnabled),
  });
  const [error, setError] = useState<unknown>();
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  const { isSubmitting, errors } = form.formState;
  const auth = form.watch("config.auth");
  const reconnect = connection?.status === "disconnected";
  const authorize = (!connection || reconnect) && (auth === "device" || auth === "oauth");
  const authorizeLabel = auth === "oauth" ? "Connect with Strava" : "Save and authorize";
  const unavailable =
    kind === "copilot"
      ? !copilotEnabled
      : (auth === "oauth" && !stravaEnabled) || (auth === "web" && !stravaWebEnabled);
  const testWeb =
    auth === "web" && (connection?.status !== "connected" || !!form.watch("credentials.password"));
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
    let testError: unknown;
    if (input.config.auth === "web" && testWeb) {
      try {
        saved = await api.connections.test(saved.id, controller.signal, stravaWebTestTimeoutSeconds);
      } catch (error) {
        testError = error;
      }
    }
    if (!controller.signal.aborted) {
      form.reset(initialValues(kind, saved));
      onSaved(saved, authorize, testError);
    }
  }

  return (
    <EditorDrawer open title={`${action} ${services[kind]}`} busy={isSubmitting} onClose={onClose}>
      {unavailable ? (
        <MessageBar intent="warning">
          <MessageBarBody>
            {kind === "copilot"
              ? "Ask the operator to configure a GitHub App with device flow and expiring user access tokens."
              : "This Strava authentication method is disabled on the server."}
          </MessageBarBody>
        </MessageBar>
      ) : (
        <Form
          onSubmit={form.handleSubmit(save)}
          submitLabel={
            testWeb ? "Save and connect" : authorize ? authorizeLabel : reconnect ? "Reconnect" : "Save"
          }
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
            <div className={ui.muted}>{guidance(kind, stravaEnabled, auth)}</div>
            {kind === "strava" && !stravaEnabled && !stravaWebEnabled && user.admin && (
              <details>
                <summary>Optional: enable Strava API discovery</summary>
                <div>
                  To enable sign-in,{" "}
                  <Link href="https://www.strava.com/settings/api" target="_blank" rel="noopener noreferrer">
                    register a Strava app
                  </Link>{" "}
                  with this portal’s hostname as the callback domain. Set
                  AGENT_AUTOMATION_ALLOW_STRAVA_API=true, AGENT_AUTOMATION_STRAVA_CLIENT_ID and
                  AGENT_AUTOMATION_STRAVA_CLIENT_SECRET in the server’s .env and recreate the container.
                </div>
                <div>
                  For website sign-in and original downloads instead, set
                  AGENT_AUTOMATION_ALLOW_STRAVA_WEB=true and recreate the container.
                </div>
              </details>
            )}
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
