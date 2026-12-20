import { Caption1, Select, Spinner, Switch } from "@fluentui/react-components";
import { useState } from "react";
import type { Agent, ModelRef } from "../../../shared/index.js";
import { api } from "../../api";
import { useResource } from "../../hooks";
import { ErrorState, useUiStyles } from "../../ui";
import { type SearchChoice, searchLabels, searchOptions, searchProvider } from "./search";

export type ChatSearchState = { scope: string; choice: SearchChoice };

export function useChatSearch(agent?: Agent, model?: ModelRef, initial?: ChatSearchState) {
  const [state, setState] = useState(initial);
  const granted = agent?.tools.some(
    (tool) => searchProvider(tool.name) && (tool.mode === "ask" || tool.mode === "allow"),
  );
  const catalog = useResource(["tools", "native"], api.nativeTools, { enabled: !!granted });
  const scope = JSON.stringify([agent?.ownerId, agent?.id, agent?.version, model?.providerId, model?.model]);
  const current = state?.scope === scope ? state : undefined;
  return {
    ...searchOptions(agent, model, current?.choice, catalog.isSuccess ? catalog.data : []),
    catalog: granted ? catalog : undefined,
    current,
    change: (choice: SearchChoice) => setState({ scope, choice }),
  };
}

export function SearchOptions({
  search,
  disabled,
}: {
  search: ReturnType<typeof useChatSearch>;
  disabled: boolean;
}) {
  const ui = useUiStyles();
  const { allowed, provider, value, change } = search;
  const catalog = search.catalog;
  if (catalog?.isPending) return <Spinner size="tiny" label="Loading search providers" />;
  if (catalog?.error) return <ErrorState error={catalog.error} onRetry={() => catalog.refetch()} />;
  if (!provider) return null;
  const enabled = value !== "off";
  return (
    <div className={ui.row}>
      <Switch
        label="Web search"
        checked={enabled}
        disabled={disabled}
        onChange={(_, data) => change({ provider, enabled: data.checked })}
      />
      {allowed.length === 1 ? (
        <Caption1 className={ui.muted}>{searchLabels[provider]}</Caption1>
      ) : (
        <Select
          size="small"
          aria-label="Web search provider"
          value={provider}
          disabled={disabled}
          onChange={(_, data) => {
            const next = allowed.find((item) => item === data.value);
            if (next) change({ provider: next, enabled });
          }}
        >
          {allowed.map((item) => (
            <option key={item} value={item}>
              {searchLabels[item]}
            </option>
          ))}
        </Select>
      )}
    </div>
  );
}
