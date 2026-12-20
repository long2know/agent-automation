import { randomUUID } from "node:crypto";
import { parse } from "lossless-json";
import { z } from "zod";
import { activitySchema } from "../../shared/index.js";
import { lockConnections } from "../connections.js";
import type { DbClient, ResolvedConnection } from "../core.js";
import { isSqlite } from "../db.js";
import { invalid } from "../errors.js";

export const stravaId = activitySchema.shape.stravaId;
export const activityId = z.union([z.uuid(), stravaId]);
export const numericId = z.union([stravaId, z.int().nonnegative()]).transform(String);
export const importKey = (id: string) => `strava-${id}-${randomUUID()}`;

export function parseJson(text: string): unknown {
  // Strava and older desktop state files may encode 64-bit identifiers as JSON numbers.
  return parse(text, null, (value) =>
    /^-?\d+$/.test(value) && !Number.isSafeInteger(Number(value)) ? value : Number(value),
  );
}

export interface Accounts {
  ownerId: string;
  sourceId: string;
  destinationId: string;
  sourceAccount: string;
  destinationAccount: string;
}

export async function lockIdentity(client: DbClient, ownerId: string, account: string, claim: string) {
  if (isSqlite(client)) return;
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    JSON.stringify([ownerId, account, claim]),
  ]);
}

export async function lockAccounts(client: DbClient, scope: Accounts) {
  await lockConnections(client, scope.ownerId, [scope.sourceId, scope.destinationId]);
  await lockIdentity(client, scope.ownerId, scope.sourceAccount, scope.destinationAccount);
}

export function accounts(
  ownerId: string,
  source: ResolvedConnection,
  destination: ResolvedConnection,
): Accounts {
  if (
    source.kind !== "strava" ||
    source.ownerId !== ownerId ||
    !source.config.accountId ||
    destination.kind !== "endurain" ||
    !destination.config.accountId ||
    !destination.config.endpoint
  ) {
    throw invalid("Configure stable Strava and Endurain account identifiers before synchronizing");
  }
  const base = destination.config.endpoint.replace(/\/(?:api\/v1\/?)?$/i, "");
  return {
    ownerId,
    sourceId: source.id,
    destinationId: destination.id,
    sourceAccount: source.config.accountId,
    destinationAccount: JSON.stringify([base, destination.config.accountId]),
  };
}
