import { z } from "zod";
import type { WebSearchResult } from "../../shared/index.js";
import { AppError } from "../errors.js";
import { assertSafeData } from "../tools/validation.js";

type Provider = WebSearchResult["provider"];
const snippetField = { brave: "description", searxng: "content", azure: "snippet" } as const;
const hit = z.object({
  url: z.string().min(1).max(2048),
  title: z.string().nullish(),
  description: z.string().nullish(),
  content: z.string().nullish(),
  snippet: z.string().nullish(),
});

export const sourceLimit = (provider: Provider) => (provider === "azure" ? 24 : 5);

function plain(text: string | null | undefined) {
  return (text ?? "")
    .replace(/<[^<>]*>/g, "")
    .replace(/[<>\p{Cc}\p{Cf}]/gu, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export function sources(provider: Provider, items: unknown[], secrets: readonly string[]) {
  const links: WebSearchResult["results"] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const data = hit.safeParse(item).data;
    if (!data || !/^https?:\/\//i.test(data.url) || /[\s\\\p{Cc}\p{Cf}]/u.test(data.url)) continue;
    const url = URL.parse(data.url);
    if (!url || url.username || url.password || url.href.length > 2048 || seen.has(url.href)) continue;
    const title = plain(data.title) || url.hostname;
    const snippet = plain(data[snippetField[provider]]);
    // Never truncate a reflected credential into an apparently safe prefix.
    try {
      assertSafeData([url.href, Object.fromEntries(url.searchParams), title, snippet], secrets);
    } catch (error) {
      if (error instanceof AppError && error.code === "invalid") continue;
      throw error;
    }
    seen.add(url.href);
    links.push({
      url: url.href,
      title: title.slice(0, 240).toWellFormed(),
      snippet: snippet.slice(0, 1200).toWellFormed(),
    });
    if (links.length === sourceLimit(provider)) break;
  }
  return links;
}
