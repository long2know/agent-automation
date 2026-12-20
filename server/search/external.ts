import { z } from "zod";
import type { Config, RunContext } from "../core.js";
import { AppError, authorization, invalid } from "../errors.js";
import { request } from "../network.js";
import { checkStatus, readJson, withDeadline } from "../providers/common.js";

const results = z.object({ results: z.array(z.unknown()).max(1000) });
const braveResults = z.object({ web: results });

async function reserveBrave(ctx: RunContext, limit: number) {
  const exhausted = () => new AppError(429, "quota", "The monthly Brave Search limit has been reached");
  if (!Number.isSafeInteger(limit) || limit < 1) throw exhausted();
  // Commit the shared UTC-month attempt before dispatch, even if the request subsequently fails.
  const period = new Date().toISOString().slice(0, 7);
  let reserved: boolean;
  try {
    const result = await ctx.app.db.query(
      `INSERT INTO search_usage (provider,period,attempts) VALUES ($1,$2,1)
       ON CONFLICT (provider,period) DO UPDATE SET attempts=search_usage.attempts+1
       WHERE search_usage.attempts < $3 RETURNING attempts`,
      ["brave", period, limit],
    );
    reserved = result.rows.length === 1;
  } catch {
    throw new AppError(
      503,
      "search_usage_unavailable",
      "Cannot check the Brave Search limit; no request sent",
    );
  }
  if (!reserved) throw exhausted();
}

function searxng(endpoint: string) {
  // This exact origin comes only from operator configuration, including local Docker services.
  if (!/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(endpoint) || !URL.canParse(endpoint))
    throw invalid("Configure a SearXNG HTTP(S) origin without credentials, path, query or fragment");
  return new URL("/search?format=json", endpoint);
}

export async function externalSearch(
  ctx: RunContext,
  settings: NonNullable<Config["search"]>,
  provider: "brave" | "searxng",
  query: string,
): Promise<unknown[]> {
  const brave = provider === "brave";
  const url = brave
    ? new URL(
        "https://api.search.brave.com/res/v1/web/search?count=5&result_filter=web&text_decorations=false",
      )
    : searxng(settings.endpoint ?? "");
  url.searchParams.set("q", query);
  const headers = new Headers({ accept: "application/json" });
  if (brave) {
    if (!settings.braveApiKey || !/^[!-~]+$/.test(settings.braveApiKey))
      throw authorization("Configure a valid Brave Search API key");
    headers.set("X-Subscription-Token", settings.braveApiKey);
    await reserveBrave(ctx, settings.braveMonthlyLimit);
  }
  const raw = await withDeadline(ctx.signal, 12_000, async (signal) => {
    const response = await request(url, { headers, signal });
    await checkStatus(response);
    return readJson(response, signal, 1024 * 1024);
  });
  const items = brave ? braveResults.safeParse(raw).data?.web.results : results.safeParse(raw).data?.results;
  if (!items)
    throw new AppError(
      502,
      "search_response",
      brave ? "Brave Search did not return web results" : "Enable the JSON search format in SearXNG",
    );
  return items;
}
