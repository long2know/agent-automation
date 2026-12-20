import { randomUUID } from "node:crypto";
import {
  type Connection,
  type ConnectionConfig,
  type ConnectionInput,
  type ConnectionKind,
  type Credentials,
  connectionConfig,
  connectionKind,
  connectionSchema,
  type ModelRef,
  pageSchema,
  type User,
} from "../shared/index.js";
import { requireAdmin } from "./auth.js";
import type { App, Config, Connections, Db, Register, ResolvedConnection, Vault } from "./core.js";
import { audit, transaction } from "./db.js";
import { AppError, authorization, conflict, forbidden, invalid, notFound } from "./errors.js";
import { endpoint } from "./network.js";
import { page, params } from "./pages.js";

const columns = `c.id,c.owner_id AS "ownerId",c.name,c.kind,c.visibility,c.config,c.status,
  c.created_at AS "createdAt",c.updated_at AS "updatedAt",c.last_success AS "lastSuccess",
  ARRAY(SELECT user_id FROM access_grants WHERE connection_id=c.id AND c.owner_id=$1) AS grants`;
const access = `c.deleted_at IS NULL AND (c.owner_id=$1 OR (c.visibility<>'private' AND EXISTS
  (SELECT FROM access_grants WHERE connection_id=c.id AND user_id=$1)))
  AND EXISTS (SELECT FROM users WHERE id=c.owner_id AND enabled)
  AND EXISTS (SELECT FROM users WHERE id=$1 AND enabled)`;
type SecretRow = Connection & { ciphertext: string | null; revision: number; accessRevision: number };
const binding = (owner: string, connection: string) =>
  `connection:${owner.toLowerCase()}:${connection.toLowerCase()}`;
const privateUrl = (kind: ConnectionKind) => kind === "webhook" || kind === "mcp";

/** Keep a concurrent disconnect or deletion from stranding a newly recorded import. */
export async function lockConnections(db: Db, ownerId: string, ids: string[]) {
  const result = await db.query(
    `SELECT c.id FROM connections c WHERE ${access} AND c.id=ANY($2::uuid[])
    AND c.status NOT IN ('disconnecting','disconnected') ORDER BY c.id FOR SHARE OF c`,
    [ownerId, ids],
  );
  if (result.rowCount !== ids.length) throw conflict("A selected connection is no longer available");
}

async function read(db: Db, ownerId: string, id: string): Promise<Connection> {
  const { rows } = await db.query<Connection>(
    `SELECT ${columns} FROM connections c WHERE ${access} AND c.id=$2`,
    [ownerId, id],
  );
  if (!rows[0]) throw notFound();
  return rows[0];
}

async function putSecret(db: Db, vault: Vault, ownerId: string, id: string, credentials: Credentials) {
  await db.query(
    `INSERT INTO credentials (connection_id,ciphertext) VALUES ($1,$2)
    ON CONFLICT (connection_id) DO UPDATE SET ciphertext=excluded.ciphertext`,
    [id, vault.seal(binding(ownerId, id), credentials)],
  );
}

async function resolve(
  db: Db,
  vault: Vault,
  ownerId: string,
  id: string,
  kind?: ConnectionKind,
  revoking = false,
): Promise<ResolvedConnection> {
  const { rows } = await db.query<SecretRow & { retry: boolean }>(
    `SELECT ${columns},s.ciphertext,c.revision,c.access_revision AS "accessRevision",
     c.updated_at < now()-interval '2 minutes' AS retry
     FROM connections c LEFT JOIN credentials s ON s.connection_id=c.id
     WHERE ${access} AND c.id=$2 AND ($3::text IS NULL OR c.kind=$3) ${revoking ? "FOR UPDATE OF c" : ""}`,
    [ownerId, id, kind],
  );
  if (!rows[0]) throw notFound();
  const { ciphertext, retry, ...connection } = rows[0];
  if (revoking && connection.ownerId !== ownerId) throw forbidden();
  if (connection.status === "disconnected") throw authorization(`Reconnect ${connection.name}`);
  if (connection.status === "disconnecting" && !(revoking && retry))
    throw conflict("Disconnect is in progress");
  const credentials = ciphertext ? vault.open(binding(connection.ownerId, connection.id), ciphertext) : {};
  if (privateUrl(connection.kind) && credentials.serviceUrl)
    connection.config.endpoint = credentials.serviceUrl;
  return { ...connection, credentials };
}

export function connectionStore({ db, vault }: Pick<App, "db" | "vault">): Connections {
  return {
    async list(ownerId, kind) {
      const { rows } = await db.query<Connection>(
        `SELECT ${columns} FROM connections c WHERE ${access} AND ($2::text IS NULL OR c.kind=$2)
        ORDER BY c.name,c.id`,
        [ownerId, kind],
      );
      return rows;
    },
    get: (ownerId, id, kind) => resolve(db, vault, ownerId, id, kind),
    async update(connection, credentials, config = connection.config) {
      if (privateUrl(connection.kind)) throw invalid("Edit this service in Connections");
      const parsed = connectionConfig.parse(config);
      const changedGrant =
        connection.config.accountId !== parsed.accountId ||
        (!connection.credentials.accessToken && !!credentials.accessToken);
      await transaction(db, async (client) => {
        const result = await client.query(
          `UPDATE connections SET config=$4,revision=revision+1,access_revision=access_revision+$5,updated_at=now()
          WHERE owner_id=$1 AND id=$2 AND revision=$3 AND status<>'disconnected'`,
          [connection.ownerId, connection.id, connection.revision, parsed, Number(changedGrant)],
        );
        if (!result.rowCount) throw conflict("Connection changed during authorization; try again");
        await putSecret(client, vault, connection.ownerId, connection.id, credentials);
      });
      Object.assign(connection, {
        credentials,
        config: parsed,
        revision: connection.revision + 1,
        accessRevision: connection.accessRevision + Number(changedGrant),
      });
    },
    async status(connection, status) {
      const result = await db.query(
        `UPDATE connections SET status=CASE WHEN status='disconnecting' THEN status ELSE $4 END,
        last_success=CASE WHEN $4='connected' THEN now() ELSE last_success END
        WHERE owner_id=$1 AND id=$2 AND revision=$3 AND status<>'disconnected'`,
        [connection.ownerId, connection.id, connection.revision, status],
      );
      if (!result.rowCount) throw conflict("Connection changed; reload before continuing");
      connection.status = status;
    },
  };
}

const secretNames: Record<ConnectionKind, string[]> = {
  azure: ["apiKey", "tenantId", "clientId", "clientSecret"],
  copilot: [],
  strava: [],
  mcp: ["token"],
  endurain: ["token"],
  webhook: ["token"],
};

function checkInput(
  config: Config,
  input: ConnectionInput,
  user: User,
  previous?: Connection,
): ConnectionConfig {
  if (input.visibility !== "private" || (previous && previous.visibility !== "private")) requireAdmin(user);
  if (input.visibility === "private" && input.grants.length)
    throw invalid("Private connections cannot be shared");
  if (input.grants.includes(user.id)) throw invalid("The owner already has access");
  if (input.visibility !== "private" && ["copilot", "strava"].includes(input.kind)) {
    throw invalid("Personal authorizations cannot be shared");
  }
  if (previous && input.kind !== previous.kind)
    throw invalid("Choose a new connection to change service type");
  const values = { ...input.config };
  const secrets = input.credentials ?? {};
  if (Object.keys(secrets).some((key) => !secretNames[input.kind].includes(key) || !secrets[key].trim())) {
    throw invalid("Invalid credentials for this service");
  }
  if (input.kind === "endurain") values.endpoint ??= "https://fitness.long2know.com";
  if (["azure", "mcp", "endurain", "webhook"].includes(input.kind)) {
    if (!values.endpoint) throw invalid("A service URL is required");
    const url = endpoint(config, values.endpoint);
    if (input.kind === "azure" && !["/", "/openai/v1", "/openai/v1/"].includes(url.pathname)) {
      throw invalid("Use the Azure resource origin");
    }
    if (input.kind === "endurain" && !["/", "/api/v1", "/api/v1/"].includes(url.pathname)) {
      throw invalid("Use the Endurain server origin");
    }
    values.endpoint = privateUrl(input.kind) ? url.origin : url.href.replace(/\/$/, "");
    if (previous && previous.config.endpoint !== values.endpoint) {
      throw invalid("Use a new connection for a different endpoint");
    }
  } else if (values.endpoint) {
    throw invalid("This provider has a fixed endpoint");
  }
  if (input.kind === "azure") values.auth ??= "key";
  if (input.kind === "endurain") values.auth ??= "bearer";
  if (input.kind === "mcp" || input.kind === "webhook") {
    values.auth = secrets.token ? "bearer" : (values.auth ?? previous?.config.auth ?? "none");
  }
  const requireSecret =
    !previous ||
    previous.status === "disconnected" ||
    previous.config.auth !== values.auth ||
    Object.keys(secrets).length > 0;
  switch (input.kind) {
    case "azure": {
      if (!values.deployments?.length || !["key", "entra"].includes(values.auth ?? "")) {
        throw invalid("Configure Azure authentication and at least one deployment");
      }
      if (values.defaultModel && !values.deployments.some((model) => model.id === values.defaultModel)) {
        throw invalid("The default deployment is not configured");
      }
      const required = values.auth === "key" ? ["apiKey"] : ["tenantId", "clientId", "clientSecret"];
      if (requireSecret && required.some((k) => !secrets[k]))
        throw invalid("Provide complete Azure credentials");
      break;
    }
    case "strava":
      if (!["oauth", "export"].includes(values.auth ?? ""))
        throw invalid("Choose OAuth or user-supplied exports");
      if (
        values.auth === "oauth" &&
        (!config.allowStravaApi || !config.stravaClientId || !config.stravaClientSecret)
      ) {
        throw invalid("Strava API access is not enabled; use exports");
      }
      if (values.auth === "export" && !values.accountId)
        throw invalid("Provide a stable source account identifier");
      if (values.auth === "oauth") values.accountId = previous?.config.accountId;
      break;
    case "copilot":
      values.auth = "device";
      if (!config.githubClientId) throw invalid("GitHub device authorization is not configured");
      break;
    case "endurain":
      if (!["bearer", "key"].includes(values.auth ?? ""))
        throw invalid("Choose Endurain API key or bearer authentication");
      if (requireSecret && !secrets.token) throw invalid("An Endurain token is required");
      if (!values.accountId) throw invalid("Provide a stable destination account identifier");
      break;
    default:
      if (!["bearer", "none"].includes(values.auth ?? ""))
        throw invalid("Choose bearer or no authentication");
      if (values.auth === "bearer" && requireSecret && !secrets.token)
        throw invalid("Provide a bearer token");
  }
  if (
    previous &&
    (input.kind === "strava" || input.kind === "endurain") &&
    (previous.config.accountId !== values.accountId || previous.config.auth !== values.auth)
  ) {
    throw invalid("Use a new connection for a different fitness account");
  }
  return values;
}

async function serviceSecret(
  app: App,
  db: Db,
  ownerId: string,
  id: string,
  input: ConnectionInput,
  config: ConnectionConfig,
  previous?: Connection,
): Promise<Credentials | undefined> {
  if (!privateUrl(input.kind)) return input.credentials;
  const proposed = endpoint(app.config, input.config.endpoint ?? "");
  const current =
    previous && previous.status !== "disconnected" ? await resolve(db, app.vault, ownerId, id) : undefined;
  const saved = current?.credentials.serviceUrl;
  if (saved && proposed.pathname !== "/" && proposed.href !== saved) {
    throw invalid("Use a new connection for a different endpoint");
  }
  const token = input.credentials?.token ?? current?.credentials.token;
  return {
    serviceUrl: saved ?? proposed.href,
    ...(config.auth === "bearer" && token ? { token } : {}),
  };
}

async function save(app: App, user: User, input: ConnectionInput, existingId?: string): Promise<Connection> {
  const id = existingId ?? randomUUID();
  return transaction(app.db, async (client) => {
    if (existingId) {
      const owned = await client.query("SELECT id FROM connections WHERE owner_id=$1 AND id=$2 FOR UPDATE", [
        user.id,
        id,
      ]);
      if (!owned.rowCount) throw notFound();
    }
    const previous = existingId ? await read(client, user.id, id) : undefined;
    if (previous?.status === "disconnecting") throw conflict("Disconnect is in progress");
    const config = checkInput(app.config, input, user, previous);
    const credentials = await serviceSecret(app, client, user.id, id, input, config, previous);
    const initial = ["device", "oauth"].includes(config.auth ?? "") ? "authorization" : "unverified";
    const status =
      previous && previous.status !== "disconnected" && initial === "authorization"
        ? previous.status
        : initial;
    const args = [user.id, id, input.kind, input.name, input.visibility, config, status];
    if (previous) {
      await client.query(
        `UPDATE connections SET name=$4,visibility=$5,config=$6,status=$7,
        updated_at=now(),revision=revision+1,access_revision=access_revision+1 WHERE owner_id=$1 AND id=$2 AND kind=$3`,
        args,
      );
      await client.query("DELETE FROM access_grants WHERE connection_id=$1", [id]);
    } else {
      await client.query(
        `INSERT INTO connections (owner_id,id,kind,name,visibility,config,status)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        args,
      );
    }
    if (input.grants.length) {
      await client.query("INSERT INTO access_grants (connection_id,user_id) SELECT $1,unnest($2::uuid[])", [
        id,
        [...new Set(input.grants)],
      ]);
    }
    if (credentials && Object.keys(credentials).length) {
      await putSecret(client, app.vault, user.id, id, credentials);
    }
    await audit(client, user.id, previous ? "connection.updated" : "connection.created", id, {
      kind: input.kind,
      visibility: input.visibility,
      grants: input.grants,
    });
    return read(client, user.id, id);
  });
}

async function disconnect(app: App, ownerId: string, id: string) {
  // Reserve first. No other resolver can now read, refresh, replace or re-enable this grant.
  const connection = await transaction(app.db, async (client) => {
    const current = await resolve(client, app.vault, ownerId, id, undefined, true);
    await client.query(
      `UPDATE connections SET revision=revision+1,access_revision=access_revision+1,status='disconnecting',updated_at=now()
      WHERE id=$1 AND owner_id=$2`,
      [id, ownerId],
    );
    await audit(client, ownerId, "connection.disconnecting", id);
    return { ...current, revision: current.revision + 1, accessRevision: current.accessRevision + 1 };
  });
  let revoked = false;
  try {
    await app.tools.disconnect(app, connection);
    revoked = true;
  } catch (error) {
    app.log.warn(
      { connectionId: id, code: error instanceof AppError ? error.code : "revocation_error" },
      "Remote revocation not confirmed",
    );
    throw new AppError(
      502,
      "revocation_unconfirmed",
      "Disconnected locally. Check the account and revoke access at the provider.",
    );
  } finally {
    await transaction(app.db, async (client) => {
      const result = await client.query(
        `UPDATE connections SET revision=revision+1,status='disconnected',updated_at=now()
        WHERE id=$1 AND owner_id=$2 AND revision=$3 AND status='disconnecting'`,
        [id, ownerId, connection.revision],
      );
      if (!result.rowCount) throw conflict("A newer disconnect has taken over");
      await client.query("DELETE FROM credentials WHERE connection_id=$1", [id]);
      await audit(client, ownerId, "connection.disconnected", id, { providerError: !revoked });
    });
  }
  return read(app.db, ownerId, id);
}

export const registerConnectionRoutes: Register = (api, app) => {
  api.get("/api/connections", async (request) => {
    const { q, kind } = pageSchema.extend({ kind: connectionKind.optional() }).parse(request.query);
    return page<Connection>(
      app.db,
      `SELECT ${columns} FROM connections c WHERE ${access}
      AND ($2::text IS NULL OR c.kind=$2) AND c.name ILIKE $3 ORDER BY c.name,c.id`,
      [request.user.id, kind, `%${q}%`],
      request.query,
    );
  });
  api.get("/api/connections/:id", (request) =>
    read(app.db, request.user.id, params.parse(request.params).id),
  );
  api.post("/api/connections", async (request, reply) => {
    const result = await save(app, request.user, connectionSchema.parse(request.body));
    return reply.code(201).send(result);
  });
  api.put("/api/connections/:id", (request) =>
    save(app, request.user, connectionSchema.parse(request.body), params.parse(request.params).id),
  );
  api.post("/api/connections/:id/test", async (request) => {
    const connection = await app.connections.get(request.user.id, params.parse(request.params).id);
    try {
      await app.tools.test(app, connection, AbortSignal.timeout(30000));
    } catch (error) {
      await app.connections.status(
        connection,
        error instanceof AppError && error.code === "authorization_required" ? "authorization" : "error",
      );
      throw error;
    }
    await app.connections.status(connection, "connected");
    return read(app.db, request.user.id, connection.id);
  });
  api.post("/api/connections/:id/disconnect", (request) =>
    disconnect(app, request.user.id, params.parse(request.params).id),
  );
  api.delete("/api/connections/:id", async (request, reply) => {
    const { id } = params.parse(request.params);
    await transaction(app.db, async (client) => {
      const { rows } = await client.query<Connection>(
        `SELECT ${columns} FROM connections c
        WHERE ${access} AND c.id=$2 FOR UPDATE OF c`,
        [request.user.id, id],
      );
      const connection = rows[0];
      if (!connection) throw notFound();
      if (connection.ownerId !== request.user.id) throw forbidden();
      if (connection.status === "disconnecting") throw conflict("Disconnect is in progress");
      if (connection.kind === "strava" || connection.kind === "endurain") {
        const unresolved = await client.query(
          `SELECT 1 FROM sync_records
          WHERE (source_id=$1 OR destination_id=$1) AND status NOT IN ('completed','migrated') LIMIT 1`,
          [id],
        );
        if (unresolved.rowCount)
          throw conflict(
            "Resolve unfinished imports before deleting this connection. You can disconnect it instead.",
          );
      }
      if (
        ["device", "oauth"].includes(connection.config.auth ?? "") &&
        connection.status !== "disconnected"
      ) {
        throw conflict("Disconnect this account before deleting it");
      }
      // Leave a credential-free key for immutable history and duplicate prevention.
      const deleted = await client.query(
        `UPDATE connections SET name='Deleted connection',deleted_at=now(),
        status='disconnected',visibility='private',config='{}',revision=revision+1,access_revision=access_revision+1,updated_at=now()
        WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL`,
        [id, request.user.id],
      );
      if (!deleted.rowCount) throw notFound();
      await client.query("DELETE FROM credentials WHERE connection_id=$1", [id]);
      await client.query("DELETE FROM access_grants WHERE connection_id=$1", [id]);
      await audit(client, request.user.id, "connection.deleted", id);
    });
    return reply.code(204).send();
  });
};

export async function rotateCredentials(app: Pick<App, "db" | "vault">): Promise<void> {
  await transaction(app.db, async (client) => {
    const rows = await client.query<{ id: string; owner_id: string; ciphertext: string }>(
      `SELECT c.id,c.owner_id,s.ciphertext FROM connections c JOIN credentials s
       ON s.connection_id=c.id ORDER BY c.id FOR UPDATE`,
    );
    for (const row of rows.rows) {
      const value = app.vault.open(binding(row.owner_id, row.id), row.ciphertext);
      await putSecret(client, app.vault, row.owner_id, row.id, value);
    }
  });
}

export async function verifyModel(app: App, ownerId: string, model: ModelRef, system = false) {
  const connection = await app.connections.get(ownerId, model.providerId);
  if (!["azure", "copilot"].includes(connection.kind)) throw invalid("Choose an AI provider");
  if (
    connection.kind === "azure" &&
    !connection.config.deployments?.some((item) => item.id === model.model)
  ) {
    throw invalid("Choose a configured Azure deployment");
  }
  if (system && (connection.visibility !== "system" || connection.ownerId !== ownerId)) {
    throw invalid("Choose a system connection you manage");
  }
}
