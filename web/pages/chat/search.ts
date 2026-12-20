import {
  type AgentInput,
  type ModelRef,
  type ToolDefinition,
  type WebSearch,
  type WebSearchResult,
  webSearch,
} from "../../../shared/index.js";

type Provider = WebSearchResult["provider"];
export const searchLabels: Record<Provider, string> = {
  brave: "Brave Search",
  searxng: "SearXNG",
  azure: "Azure Web IQ",
};
const providers = webSearch.options.filter((item) => item !== "off");

export function searchProvider(tool: string) {
  return providers.find((provider) => tool === `search.${provider}`);
}

export type SearchChoice = { provider: Provider; enabled: boolean };

export function searchOptions(
  agent?: AgentInput,
  model?: ModelRef,
  choice?: SearchChoice,
  catalog?: ToolDefinition[],
) {
  const allowed = providers.filter(
    (provider) =>
      agent?.enabled &&
      agent.maxToolCalls > 0 &&
      agent.maxTurns > 1 &&
      agent.tools.some(
        (grant) =>
          grant.name === `search.${provider}` &&
          (grant.mode === "allow" || grant.mode === "ask") &&
          (!catalog ||
            catalog.some(
              (tool) =>
                tool.name === grant.name &&
                tool.connectionId === grant.connectionId &&
                (!tool.supportedModels || !model || tool.supportedModels.includes(model.model)),
            )) &&
          (provider === "azure"
            ? !!grant.connectionId && (!model || grant.connectionId === model.providerId)
            : !grant.connectionId),
      ),
  );
  const selected = allowed.find((provider) => provider === choice?.provider);
  // A revoked grant or a changed model must not silently activate a different search provider.
  const value: WebSearch = selected && choice?.enabled ? selected : "off";
  return { allowed, provider: selected ?? allowed[0], value };
}
