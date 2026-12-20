import { Badge, Button, Caption1, Select, Text } from "@fluentui/react-components";
import { ArrowSyncRegular } from "@fluentui/react-icons";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { Connection, Dashboard, ModelInfo } from "../../../shared/index.js";
import { api } from "../../api";
import { useAction, useResource, useSession } from "../../hooks";
import {
  ConfirmDialog,
  ErrorState,
  FormField,
  Grid,
  type GridColumn,
  Panel,
  QueryState,
  StatusBadge,
  useUiStyles,
} from "../../ui";
import { services } from "./config";

function metric(value?: number | null) {
  return value == null ? "Unknown" : value.toLocaleString(undefined, { maximumSignificantDigits: 10 });
}

function available(provider: Connection) {
  return provider.status === "connected" || provider.status === "unverified";
}

export function ModelCatalog({ provider, automatic }: { provider: Connection; automatic?: boolean }) {
  const ui = useUiStyles();
  const { user } = useSession();
  const [requested, setRequested] = useState(false);
  const enabled = (requested || automatic === true) && available(provider);
  const models = useResource(
    ["models", provider.id],
    (signal) => api.connections.models(provider.id, signal),
    {
      enabled,
    },
  );
  const choose = useAction(
    (model: string) => api.updateSettings({ ...user.settings, model: { providerId: provider.id, model } }),
    ["session"],
    "Default model updated",
  );
  const current = user.settings.model;
  const azure = provider.kind === "azure";
  const ollama = provider.kind === "ollama";
  const columns: GridColumn<ModelInfo>[] = [
    {
      key: "model",
      label: azure ? "Deployment" : "Model",
      value: (model) => model.id,
      render: (model) => (
        <div>
          <Text weight="semibold">{model.name ?? model.id}</Text>
          {model.name && model.name !== model.id && <div>{model.id}</div>}
          <div className={ui.row}>
            {model.id === provider.config.defaultModel && <Badge appearance="tint">Provider default</Badge>}
            {model.id === provider.config.memoryModel && <Badge appearance="tint">Memory model</Badge>}
            <Badge appearance="tint">Streaming</Badge>
            <Badge appearance="outline">{model.tools ? "Tools" : "No tools"}</Badge>
            <Badge appearance="outline">
              {model.structured ? "Structured output" : "No structured output"}
            </Badge>
          </div>
          <Caption1 className={ui.muted}>
            {ollama
              ? `Context: ${metric(model.contextLength ?? provider.config.contextLength)} tokens`
              : `Max output: ${metric(model.maxTokens)} tokens`}
            <br />
            Reasoning: {model.reasoning.join(", ") || "No selectable effort"}
            <br />
            {azure
              ? `Cost per million: ${metric(model.inputCostPerMillion)} input · ${metric(model.outputCostPerMillion)} output`
              : ollama
                ? "Operator-managed Ollama server"
                : `Premium request multiplier: ${metric(model.multiplier)}`}
          </Caption1>
        </div>
      ),
    },
    {
      key: "default",
      label: "User default",
      value: (model) => current?.providerId === provider.id && current.model === model.id,
      interactive: true,
      render: (model) =>
        current?.providerId === provider.id && current.model === model.id ? (
          <StatusBadge status="enabled" label="My default" />
        ) : (
          <Button
            aria-label={`Set as default: ${model.id} on ${provider.name}`}
            disabled={choose.isPending || models.isFetching}
            onClick={() => choose.mutate(model.id)}
          >
            Set as default
          </Button>
        ),
    },
    { key: "tools", label: "Tools", value: (model) => model.tools, hidden: true },
    { key: "structured", label: "Structured output", value: (model) => model.structured, hidden: true },
    { key: "tokens", label: "Max output", value: (model) => model.maxTokens, hidden: true },
    { key: "reasoning", label: "Reasoning", value: (model) => model.reasoning.join(", "), hidden: true },
  ];

  if (!available(provider)) return null;
  return (
    <Panel
      title="Available models"
      description={
        azure
          ? "Discovery validates resource access and lists your configured deployment aliases and capabilities."
          : ollama
            ? "Only the installed model configured by the operator is available. Select it on a job or agent to use Ollama without changing your default."
            : "Capabilities vary by model, Copilot entitlement and organization policy. Check each model before assigning it to an agent."
      }
      actions={
        <Button
          icon={<ArrowSyncRegular />}
          disabled={models.isFetching}
          onClick={() => (enabled ? models.refetch() : setRequested(true))}
        >
          {enabled ? "Refresh models" : "Discover models"}
        </Button>
      }
    >
      {choose.error && <ErrorState error={choose.error} />}
      {enabled && (
        <QueryState query={models}>
          {(items) => (
            <>
              {items.length > 0 && (
                <div className={ui.muted}>
                  Setting a default authorizes {provider.name} to process prompts and included context when no
                  job or agent model is selected.
                </div>
              )}
              <Grid label="Available models" items={items} columns={columns} empty="No available models." />
            </>
          )}
        </QueryState>
      )}
    </Panel>
  );
}

export function ModelBrowser({ providers }: { providers: Connection[] }) {
  const ui = useUiStyles();
  const { user, azureDefault } = useSession();
  const [id, setId] = useState((user.settings.model ?? azureDefault)?.providerId ?? "");
  const provider = providers.find((item) => item.id === id);
  return (
    <>
      <Panel title="Discover models">
        <FormField label="Provider">
          <Select
            value={provider?.id ?? ""}
            onChange={(_, data) => setId(data.value)}
            disabled={!providers.length}
          >
            <option value="">
              {providers.length ? "Choose a provider" : "Add a provider to get started"}
            </option>
            {providers.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} · {services[item.kind]}
                {item.managed && " · Environment"}
              </option>
            ))}
          </Select>
        </FormField>
        {provider && (
          <div className={ui.row}>
            <StatusBadge status={provider.status} />
            <Link to={`?id=${provider.id}`}>{provider.managed ? "View provider" : "Manage provider"}</Link>
            {!available(provider) && <span>Resolve the connection status before discovering models.</span>}
          </div>
        )}
      </Panel>
      {provider && <ModelCatalog key={provider.id} provider={provider} automatic />}
    </>
  );
}

export function DefaultModel({ providers }: { providers: Connection[] }) {
  const { user, azureDefault } = useSession();
  const model = user.settings.model;
  const provider = providers.find((item) => item.id === model?.providerId);
  const [confirm, setConfirm] = useState(false);
  const clear = useAction(
    () => api.updateSettings({ ...user.settings, model: undefined }),
    ["session"],
    "User default cleared",
  );
  return (
    <Panel
      title="My default model"
      description={
        model ? `${provider?.name ?? "Unavailable provider"} · ${model.model}` : "No user default selected"
      }
      actions={
        model && (
          <Button onClick={() => setConfirm(true)} disabled={clear.isPending}>
            Clear default
          </Button>
        )
      }
    >
      <div>
        <Link to="/automations">Job overrides</Link> take priority over{" "}
        <Link to="/agents">agent models and explicit fallbacks</Link>. If neither the job nor the agent
        selects a model, your default applies first, then an authorized system default.
        {azureDefault && (
          <>
            {" "}
            If none is configured, managed Azure uses{" "}
            <Link to={`?id=${azureDefault.providerId}`}>{azureDefault.model}</Link>.
          </>
        )}{" "}
        Manage your <Link to="/settings">token budget</Link>.
        {user.admin && (
          <>
            {" "}
            Configure the <Link to="/admin">system default</Link> in Administration.
          </>
        )}
      </div>
      {confirm && (
        <ConfirmDialog
          open
          title="Clear your default model?"
          message="Jobs and agents without a model override will use the authorized system default or managed Azure fallback, if available."
          busy={clear.isPending}
          error={clear.error}
          confirmLabel="Clear default"
          onCancel={() => {
            clear.reset();
            setConfirm(false);
          }}
          onConfirm={() => clear.mutate(undefined, { onSuccess: () => setConfirm(false) })}
        />
      )}
    </Panel>
  );
}

export function ModelUsage({ dashboard }: { dashboard: Dashboard }) {
  const columns: GridColumn<Dashboard["usage"][number]>[] = [
    { key: "model", label: "Model", value: (row) => row.model },
    { key: "calls", label: "Calls", value: (row) => row.calls, render: (row) => metric(row.calls) },
    { key: "tokens", label: "Tokens", value: (row) => row.tokens, render: (row) => metric(row.tokens) },
    { key: "cost", label: "Estimated cost", value: (row) => row.cost, render: (row) => metric(row.cost) },
  ];
  return (
    <Panel
      title="Model usage"
      description={`Today: ${metric(dashboard.tokens)} tokens · Estimated cost: ${metric(dashboard.cost)}`}
    >
      <div>
        Top 20 models across your providers over the last 14 days. Incomplete totals are unknown. See{" "}
        <Link to="/history">execution history</Link> for individual calls and provider limits.
      </div>
      <Grid
        label="Model usage"
        items={dashboard.usage}
        rowId={(row) => row.model}
        columns={columns}
        empty="No model calls recorded in the last 14 days."
      />
    </Panel>
  );
}
