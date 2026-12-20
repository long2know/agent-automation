import { AzureAuthorityHosts, ClientSecretCredential } from "@azure/identity";
import { z } from "zod";
import type { AzureCredit } from "../shared/index.js";
import type { App, Config, Register } from "./core.js";
import { AppError, notFound } from "./errors.js";
import { request } from "./network.js";
import { checkStatus, readJson } from "./providers/common.js";

const TIMEOUT_MS = 12_000;
const SUCCESS_TTL_MS = 60 * 60_000;
const FAILURE_TTL_MS = 5 * 60_000;

const billing = z.object({
  monthlyUsd: z.number().positive().multipleOf(0.01),
  subscriptionId: z.guid(),
  tenantId: z.guid(),
  clientId: z.guid(),
  clientSecret: z.string().trim().min(1),
});
const costs = z.object({
  properties: z.object({
    nextLink: z.null().optional(),
    columns: z.array(z.object({ name: z.string().min(1) })),
    rows: z.array(z.array(z.unknown())),
  }),
});
const unavailable = (message: string) => new AppError(502, "credit_unavailable", message);
const noData = () => unavailable("Azure has not reported costs for this billing period yet");

export async function canViewCredit(app: App, ownerId: string): Promise<boolean> {
  const viewer = app.config.azureCredit?.viewer;
  if (!viewer) return false;
  const { rows } = await app.db.query<{ uid: string }>("SELECT uid FROM users WHERE id=$1 AND enabled", [
    ownerId,
  ]);
  return Boolean(rows[0]?.uid && viewer === `authentik:${rows[0].uid}`);
}

function totalUsd(document: unknown): number {
  const parsed = costs.safeParse(document);
  if (!parsed.success) throw unavailable("Azure Cost Management returned incomplete cost data");
  const { columns, rows } = parsed.data.properties;
  if (!rows.length) throw noData();
  const names = columns.map(({ name }) => (name === "PreTaxCost" || name === "totalCost" ? "Cost" : name));
  const row = rows[0];
  const total = row[names.indexOf("Cost")];
  if (
    rows.length !== 1 ||
    row.length !== names.length ||
    new Set(names).size !== names.length ||
    row[names.indexOf("Currency")] !== "USD" ||
    typeof total !== "number" ||
    !Number.isFinite(total) ||
    total < 0
  ) {
    throw unavailable("Azure Cost Management did not report a single subscription total in USD");
  }
  return total;
}

async function authorize(config: z.infer<typeof billing>, signal: AbortSignal) {
  try {
    const credential = new ClientSecretCredential(config.tenantId, config.clientId, config.clientSecret, {
      authorityHost: AzureAuthorityHosts.AzurePublicCloud,
    });
    return await credential.getToken("https://management.azure.com/.default", { abortSignal: signal });
  } catch (error) {
    signal.throwIfAborted();
    const status = z.object({ statusCode: z.int().min(400).max(599) }).safeParse(error);
    const detail = status.success ? ` (HTTP ${status.data.statusCode})` : "";
    throw unavailable(`Microsoft Entra ID could not authorize the billing service principal${detail}`);
  }
}

async function fetchCredit(config: Config, signal: AbortSignal): Promise<AzureCredit> {
  const parsed = billing.safeParse(config.azureCredit);
  if (!parsed.success || parsed.data.clientSecret === config.azure?.apiKey) {
    throw new AppError(
      503,
      "credit_configuration",
      "Check the monthly USD credit, subscription and separate billing service principal",
    );
  }
  const { monthlyUsd, subscriptionId } = parsed.data;
  const access = await authorize(parsed.data, signal);
  signal.throwIfAborted();
  if (!access?.token || !/^[!-~]+$/.test(access.token)) {
    throw unavailable("Microsoft Entra ID did not issue a usable billing access token");
  }
  const response = await request(
    `https://management.azure.com/subscriptions/${subscriptionId}/providers/Microsoft.CostManagement/query?api-version=2026-06-01`,
    {
      method: "POST",
      signal,
      headers: { authorization: `Bearer ${access.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        type: "ActualCost",
        timeframe: "BillingMonthToDate",
        dataset: { granularity: "None", aggregation: { totalCost: { name: "PreTaxCost", function: "Sum" } } },
      }),
    },
  );
  if (response.status === 204) throw noData();
  if (response.status === 429) await checkStatus(response);
  if (response.status !== 200) {
    await response.body?.cancel();
    throw unavailable(`Azure Cost Management rejected the request (HTTP ${response.status})`);
  }
  const usedUsd = totalUsd(await readJson(response, signal));
  return {
    monthlyUsd,
    usedUsd,
    remainingUsd: Math.max(0, monthlyUsd - usedUsd),
    checkedAt: new Date().toISOString(),
  };
}

// A caller can stop waiting without cancelling the subscription lookup shared by other tabs.
async function waitFor(signal: AbortSignal, action: () => Promise<AzureCredit>): Promise<AzureCredit> {
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const cancel = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([action(), cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export const registerCreditRoutes: Register = (api, app) => {
  let lookup: Promise<AzureCredit> | undefined;
  let expires = 0;

  async function refresh() {
    const started = Date.now();
    const deadline = AbortSignal.timeout(TIMEOUT_MS);
    expires = Infinity;
    try {
      const result = await waitFor(deadline, () => fetchCredit(app.config, deadline));
      expires = started + SUCCESS_TTL_MS;
      return result;
    } catch (error) {
      const retryAfter = error instanceof AppError ? (error.retryAfter ?? 0) : 0;
      expires = started + Math.max(FAILURE_TTL_MS, retryAfter * 1000);
      if (deadline.aborted) throw new AppError(504, "timeout", "The Azure credit lookup timed out");
      throw error;
    }
  }

  api.get("/api/azure/credit", async (req) => {
    if (!(await canViewCredit(app, req.user.id))) throw notFound();
    return waitFor(req.signal, () => {
      if (!lookup || Date.now() >= expires) lookup = refresh();
      return lookup;
    });
  });
};
