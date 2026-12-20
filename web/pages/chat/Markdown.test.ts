import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "./Markdown";

function render(content: string) {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Markdown, { content })),
  );
}

test("chat Markdown never loads remote media, executes HTML or activates non-web links", () => {
  const html = render(
    `**Answer** ![chart](https://example.invalid/tracker) [bad](javascript:alert)

<video src="https://example.invalid/embed"></video>

[Source](https://example.invalid/article)`,
  );
  assert.match(html, /<strong>Answer<\/strong>/);
  assert.doesNotMatch(html, /<img|<video|tracker|javascript:/i);
  assert.match(html, /href="https:\/\/example.invalid\/article"/);
  assert.match(html, /rel="noopener noreferrer/);
});

test("streaming code stays escaped, highlighted and copyable before and after the closing fence", () => {
  const fragment = '```ts\nconst value = "<iframe>";';
  for (const content of [fragment, `${fragment}\n\`\`\``]) {
    const html = render(content);
    assert.match(html, /hljs-keyword/);
    assert.match(html, /&lt;iframe&gt;/);
    assert.match(html, /aria-label="Copy code"/);
  }
});
