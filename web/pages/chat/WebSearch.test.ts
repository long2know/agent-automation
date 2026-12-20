import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { agentSchema, type ExecutionStep, type WebSearchResult } from "../../../shared/index.js";
import { SearchSources } from "./SearchSources";
import { searchOptions } from "./search";

test("chat search is opt-in, grant-bound and never changes providers after a model or permission change", () => {
  const model = { providerId: "68a40855-cdb4-46e2-be74-a916815be646", model: "team" };
  const agent = agentSchema.parse({
    name: "Researcher",
    instructions: "Cite public sources.",
    tools: [
      { name: "search.brave", mode: "ask" },
      { name: "search.searxng", mode: "read" },
      { name: "search.azure", mode: "allow", connectionId: model.providerId },
    ],
  });
  const choice = { provider: "azure", enabled: true } as const;
  assert.deepEqual(searchOptions(agent, model).allowed, ["brave", "azure"]);
  assert.equal(searchOptions(agent, model).value, "off");
  assert.equal(searchOptions(agent, model, choice).value, "azure");
  const catalog = [
    {
      name: "search.azure",
      connectionId: model.providerId,
      supportedModels: ["team"],
      description: "Web IQ",
      effect: "communicate" as const,
      inputSchema: {},
      outputSchema: {},
    },
  ];
  assert.equal(searchOptions(agent, model, choice, catalog).value, "azure");
  assert.deepEqual(searchOptions(agent, { ...model, model: "chat-only" }, choice, catalog).allowed, []);
  assert.equal(searchOptions(agent, { ...model, providerId: "other" }, choice).value, "off");
  agent.tools[2].mode = "deny";
  assert.equal(searchOptions(agent, model, choice).value, "off");
  agent.tools = [
    { name: "search.azure", mode: "allow" },
    { name: "search.brave", mode: "allow", connectionId: model.providerId },
  ];
  assert.deepEqual(searchOptions(agent, model, choice).allowed, []);
});

test("search sources require a matching tool result and expose only safe, isolated web links", () => {
  const output: WebSearchResult = {
    provider: "brave",
    query: "example",
    results: [
      "https://example.invalid/article",
      "https://example.invalid/article",
      "javascript:alert(1)",
      "//example.invalid/relative",
      "https://name:password@example.invalid/private",
      "https://example.invalid/\\malformed",
    ].map((url) => ({ url, title: "<img src=x>", snippet: "<script>test</script>" })),
  };
  const tool: ExecutionStep = {
    key: "tool:chat:1:search.brave",
    status: "succeeded",
    input: {},
    output,
    error: null,
    durationMs: 20,
  };
  const render = () => renderToStaticMarkup(createElement(SearchSources, { tool }));
  const html = render();
  assert.match(html, /Brave Search sources/);
  assert.equal(html.match(/href=/g)?.length, 1);
  assert.match(html, /href="https:\/\/example.invalid\/article"/);
  assert.match(html, /rel="noopener noreferrer nofollow"/);
  assert.match(html, /&lt;img src=x&gt;/);
  assert.doesNotMatch(html, /<img|<script|javascript:|password|malformed/i);
  tool.key = "tool:chat:1:search.azure";
  assert.equal(render(), "");
  tool.output = { provider: "azure", results: "not links" };
  assert.equal(render(), "");
});
