import { Caption1, Field, makeStyles, Select, tokens } from "@fluentui/react-components";
import { useState } from "react";
import { Link } from "react-router-dom";
import { type ModelRef, type ProviderKind, providerKinds, type Reasoning } from "../shared/index.js";
import { allPages, api } from "./api";
import { useResource, useSession } from "./hooks";
import { AzureCreditIndicator } from "./pages/connections/AzureCredit";
import { services } from "./pages/connections/config";
import { ErrorState, useUiStyles } from "./surfaces";

const useStyles = makeStyles({
  fields: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 11rem), 1fr))",
    gap: tokens.spacingHorizontalM,
  },
});

async function providers(kind: ProviderKind, signal: AbortSignal) {
  return allPages((params, s) => api.connections.list({ ...params, kind }, s), signal);
}

type Props = {
  value?: ModelRef;
  inherited?: ModelRef;
  onChange: (model: ModelRef | undefined) => void;
  reasoning?: Reasoning;
  onReasoningChange?: (reasoning: Reasoning | undefined) => void;
  required?: boolean;
  disabled?: boolean;
  system?: boolean;
};

export function ModelPicker({
  value,
  inherited,
  onChange,
  reasoning,
  onReasoningChange,
  required,
  disabled,
  system,
}: Props) {
  const ui = useUiStyles();
  const styles = useStyles();
  const { user, azureDefault, canViewAzureCredit } = useSession();
  const [pendingProvider, setPendingProvider] = useState("");
  const providerId = value?.providerId ?? pendingProvider;
  const connections = useResource(["connections", "providers"], async (signal) => {
    const byKind = await Promise.all(providerKinds.map((kind) => providers(kind, signal)));
    return byKind.flat();
  });
  const options = connections.data?.filter(
    (c) => !system || (!c.managed && c.visibility === "system" && c.ownerId === user.id),
  );
  const current = options?.find((c) => c.id === providerId);
  // Inherited models are display hints only. Do not turn them into saved overrides.
  const fallback = required || system ? undefined : (inherited ?? azureDefault);
  const effective = providerId ? current : options?.find((c) => c.id === fallback?.providerId);
  const unavailable = (status: string) => ["disconnected", "disconnecting", "authorization"].includes(status);
  const models = useResource(["models", providerId], (signal) => api.connections.models(providerId, signal), {
    enabled: !!current && !unavailable(current.status),
  });
  const model = models.data?.find((m) => m.id === value?.model);
  const efforts = model?.reasoning ?? [];

  return (
    <div className={ui.stack}>
      <div className={styles.fields}>
        <Field
          label="Provider"
          required={required}
          hint={options?.length === 0 ? <Link to="/providers">Configure an AI provider</Link> : undefined}
        >
          <Select
            value={providerId}
            required={required}
            disabled={disabled || connections.isPending}
            onChange={(_, data) => {
              setPendingProvider(data.value);
              onChange(undefined);
              onReasoningChange?.(undefined);
            }}
          >
            <option value="">
              {connections.isPending ? "Loading…" : required ? "Select provider" : "Use default"}
              {!connections.isPending && !required && !system && inherited && ` · ${inherited.model}`}
            </option>
            {providerId && !current && (
              <option value={providerId} disabled>
                Unavailable provider
              </option>
            )}
            {options?.map((c) => (
              <option key={c.id} value={c.id} disabled={unavailable(c.status)}>
                {c.name} · {c.managed ? "Environment" : services[c.kind]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Model" required={required || !!providerId}>
          <Select
            value={value?.model ?? ""}
            disabled={disabled || !providerId}
            required={required || !!providerId}
            onChange={(_, data) => {
              setPendingProvider(data.value ? "" : providerId);
              onChange(data.value ? { providerId, model: data.value } : undefined);
              onReasoningChange?.(undefined);
            }}
          >
            <option value="">
              {!providerId
                ? "Choose a provider first"
                : models.isFetching
                  ? "Loading…"
                  : models.data?.length === 0
                    ? "No models available"
                    : "Select model"}
            </option>
            {value?.model && !model && (
              <option value={value.model} disabled>
                {value.model}
                {!models.isPending && " · Unavailable"}
              </option>
            )}
            {models.data?.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name ?? m.id}
              </option>
            ))}
          </Select>
        </Field>
        {onReasoningChange && (efforts.length > 0 || reasoning) && (
          <Field label="Reasoning effort">
            <Select
              value={reasoning ?? ""}
              disabled={disabled}
              onChange={(_, data) => onReasoningChange(efforts.find((effort) => effort === data.value))}
            >
              <option value="">Model default</option>
              {reasoning && !efforts.includes(reasoning) && (
                <option value={reasoning} disabled>
                  {reasoning} · Unavailable
                </option>
              )}
              {efforts.map((effort) => (
                <option key={effort} value={effort}>
                  {effort}
                </option>
              ))}
            </Select>
          </Field>
        )}
      </div>
      {effective?.kind === "azure" && (effective.managed || canViewAzureCredit) && (
        <div className={ui.row}>
          {effective.managed && (
            <Caption1 className={ui.muted}>
              Managed Azure{!providerId && !inherited && " fallback"}
              {effective.config.defaultModel && ` · Default: ${effective.config.defaultModel}`}
              {effective.config.memoryModel && ` · Memory: ${effective.config.memoryModel}`}
            </Caption1>
          )}
          <AzureCreditIndicator />
        </div>
      )}
      {effective?.kind === "ollama" && (
        <Caption1 className={ui.muted}>
          Ollama · {effective.config.contextLength?.toLocaleString()} context tokens. For slow models, adjust
          the agent and job timeouts.
        </Caption1>
      )}
      {connections.error && <ErrorState error={connections.error} onRetry={() => connections.refetch()} />}
      {models.error && <ErrorState error={models.error} onRetry={() => models.refetch()} />}
    </div>
  );
}
