import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type AgentInput,
  agentSchema,
  type Memory,
  memorySchema,
  pageSchema,
  type Resource,
  type SkillInput,
  skillSchema,
} from "../shared/index.js";
import { verifyModel } from "./connections.js";
import type { App, DbClient, Register } from "./core.js";
import { audit, inList, like, lock, sql, transaction } from "./db.js";
import { AppError, conflict, invalid, notFound } from "./errors.js";
import { page, params } from "./pages.js";
import { assertSafeData, validateSchema } from "./tools/validation.js";

type Kind = "agent" | "skill";
type Definition = Resource & { version: number; config: AgentInput | SkillInput };
const metadata = `id,owner_id AS "ownerId",created_at AS "createdAt",updated_at AS "updatedAt"`;
const columns = `${metadata},config,version`;
const memoryColumns = `${metadata},text,agent_id AS "agentId",automation_id AS "automationId"`;

function toResource(row: Definition) {
  const { config, ...resource } = row;
  return { ...config, ...resource };
}

async function validateAgent(app: App, ownerId: string, input: AgentInput) {
  for (const model of [input.model, input.fallback]) if (model) await verifyModel(app, ownerId, model);
  if (new Set(input.skillIds).size !== input.skillIds.length) throw invalid("Select each skill once");
  if (
    new Set(input.tools.map((tool) => `${tool.name}:${tool.connectionId ?? ""}`)).size !== input.tools.length
  ) {
    throw invalid("Each operation and connection must have a single permission");
  }
  if (input.tools.some((tool) => tool.connectionId)) {
    const allowed = new Set((await app.connections.list(ownerId)).map((c) => c.id));
    if (input.tools.some((tool) => tool.connectionId && !allowed.has(tool.connectionId))) throw notFound();
  }
}

async function assign(client: DbClient, ownerId: string, id: string, input: AgentInput) {
  if (input.delegates.length) {
    const selected = `id ${inList(client, "$3")}`;
    const delegates = sql(
      client,
      "(t.config->'delegates') ? a.id::text",
      "a.id IN (SELECT value FROM json_each(t.config,'$.delegates'))",
    );
    const { rows } = await client.query<{ found: number; cycle: boolean }>(
      `
      WITH RECURSIVE targets AS (
        SELECT id,config FROM agents WHERE owner_id=$1 AND ${selected}
        UNION
        SELECT a.id,a.config FROM agents a JOIN targets t ON ${delegates}
        WHERE a.owner_id=$1
      ) SELECT CAST(count(*) FILTER (WHERE ${selected}) AS int) AS found,
        EXISTS(SELECT 1 FROM targets WHERE id=$2) AS ${sql(client, "cycle", '"bool:cycle"')} FROM targets`,
      [ownerId, id, input.delegates],
    );
    if (rows[0].cycle) throw invalid("Agent delegation cannot form a cycle");
    if (rows[0].found !== input.delegates.length) throw invalid("Select distinct agents you own");
  }
  await client.query("DELETE FROM agent_tools WHERE agent_id=$1", [id]);
  await client.query("DELETE FROM agent_skills WHERE owner_id=$1 AND agent_id=$2", [ownerId, id]);
  await client.query(
    `INSERT INTO agent_skills (owner_id,agent_id,skill_id)
    SELECT $1,$2,${sql(client, "unnest($3::uuid[])", "value FROM json_each($3)")}`,
    [ownerId, id, input.skillIds],
  );
  await client.query(
    `INSERT INTO agent_tools (agent_id,name,connection_id,mode,constraints)
    ${sql(
      client,
      `SELECT $1,name,"connectionId",mode,COALESCE(constraints,'{}'::jsonb)
      FROM jsonb_to_recordset($2::jsonb) AS x(name text,"connectionId" uuid,mode text,constraints jsonb)`,
      `SELECT $1,value->>'name',value->>'connectionId',value->>'mode',COALESCE(value->'constraints','{}')
      FROM json_each($2)`,
    )}`,
    [id, JSON.stringify(input.tools)],
  );
}

function versionTag(header: string | undefined) {
  if (!header) throw new AppError(428, "version_required", "Supply the original version in If-Match");
  const match = /^"([1-9]\d{0,9})"$/.exec(header);
  if (!match || Number(match[1]) > 2147483647) throw invalid("If-Match must be a quoted version number");
  return Number(match[1]);
}

async function save(
  app: App,
  kind: Kind,
  ownerId: string,
  body: unknown,
  existing?: { id: string; version: number },
) {
  const config = kind === "agent" ? agentSchema.parse(body) : skillSchema.parse(body);
  assertSafeData(config);
  if (config.outputSchema) validateSchema(config.outputSchema);
  const id = existing?.id ?? randomUUID();
  if ("skillIds" in config) {
    // Deactivation must still work after a referenced account was revoked.
    const prior =
      existing && !config.enabled
        ? (
            await app.db.query<{ config: AgentInput }>(
              "SELECT config FROM agents WHERE owner_id=$1 AND id=$2 AND version=$3",
              [ownerId, id, existing.version],
            )
          ).rows[0]
        : undefined;
    if (!prior || !isDeepStrictEqual({ ...prior.config, enabled: false }, config))
      await validateAgent(app, ownerId, config);
  }
  return transaction(app.db, async (client) => {
    // Serialize changes to the owner's delegation graph, including edits to disjoint nodes.
    if (kind === "agent") await client.query(`SELECT id FROM users WHERE id=$1 ${lock(client)}`, [ownerId]);
    const statement = existing
      ? `UPDATE ${kind}s SET version=version+1,config=$3,updated_at=now() WHERE owner_id=$1 AND id=$2 AND version=$4`
      : `INSERT INTO ${kind}s (owner_id,id,config) VALUES ($1,$2,$3)`;
    const { rows } = await client.query<Definition>(`${statement} RETURNING ${columns}`, [
      ownerId,
      id,
      config,
      ...(existing ? [existing.version] : []),
    ]);
    if (!rows[0]) {
      const owned = await client.query(`SELECT 1 FROM ${kind}s WHERE owner_id=$1 AND id=$2`, [ownerId, id]);
      if (!owned.rowCount) throw notFound();
      throw new AppError(412, "stale_version", `This ${kind} has changed. Reopen it before saving.`);
    }
    if ("skillIds" in config) await assign(client, ownerId, id, config);
    await client.query(
      `INSERT INTO ${kind}_versions (owner_id,${kind}_id,version,config) VALUES ($1,$2,$3,$4)`,
      [ownerId, id, rows[0].version, config],
    );
    await audit(client, ownerId, `${kind}.${existing ? "updated" : "created"}`, id, {
      version: rows[0].version,
    });
    return toResource(rows[0]);
  });
}

export const registerDefinitions: Register = (api, app) => {
  for (const kind of ["agent", "skill"] as const) {
    const base = `/api/${kind}s`;
    api.get(base, async (request) => {
      const { q } = pageSchema.parse(request.query);
      const result = await page<Definition>(
        app.db,
        `SELECT ${columns} FROM ${kind}s
        WHERE owner_id=$1 AND config->>'name' ${like(app.db)} $2 ORDER BY updated_at DESC,id`,
        [request.user.id, `%${q}%`],
        request.query,
      );
      return { ...result, items: result.items.map(toResource) };
    });
    api.get(`${base}/:id`, async (request, reply) => {
      const { rows } = await app.db.query<Definition>(
        `SELECT ${columns} FROM ${kind}s WHERE owner_id=$1 AND id=$2`,
        [request.user.id, params.parse(request.params).id],
      );
      if (!rows[0]) throw notFound();
      reply.header("ETag", `"${rows[0].version}"`);
      return toResource(rows[0]);
    });
    api.get(`${base}/:id/versions`, async (request) => {
      const result = await page<Definition>(
        app.db,
        `SELECT ${kind}_id AS id,owner_id AS "ownerId",
        created_at AS "createdAt",created_at AS "updatedAt",config,version FROM ${kind}_versions
        WHERE owner_id=$1 AND ${kind}_id=$2 ORDER BY version DESC`,
        [request.user.id, params.parse(request.params).id],
        request.query,
      );
      return { ...result, items: result.items.map(toResource) };
    });
    api.post(base, async (request, reply) => {
      const resource = await save(app, kind, request.user.id, request.body);
      reply.header("ETag", `"${resource.version}"`);
      return reply.code(201).send(resource);
    });
    api.put(`${base}/:id`, async (request, reply) => {
      const resource = await save(app, kind, request.user.id, request.body, {
        id: params.parse(request.params).id,
        version: versionTag(request.headers["if-match"]),
      });
      reply.header("ETag", `"${resource.version}"`);
      return resource;
    });
    api.delete(`${base}/:id`, async (request, reply) => {
      const { id } = params.parse(request.params);
      await transaction(app.db, async (client) => {
        if (kind === "agent") {
          await client.query(`SELECT id FROM users WHERE id=$1 ${lock(client)}`, [request.user.id]);
          const delegate = sql(
            client,
            "config->'delegates' ? $2",
            "$2 IN (SELECT value FROM json_each(config,'$.delegates'))",
          );
          const step = sql(
            client,
            "spec->'steps' @> jsonb_build_array(jsonb_build_object('agentId',$2::text))",
            "EXISTS(SELECT 1 FROM json_each(spec,'$.steps') WHERE value->>'agentId'=$2)",
          );
          const references = await client.query(
            `SELECT 1 FROM agents WHERE owner_id=$1 AND ${delegate}
            UNION ALL SELECT 1 FROM automations WHERE owner_id=$1 AND ${step}
            UNION ALL SELECT 1 FROM executions WHERE owner_id=$1 AND status IN ('queued','running','approval','waiting')
              AND ${step} LIMIT 1`,
            [request.user.id, id],
          );
          if (references.rowCount)
            throw conflict("Remove references to this agent and finish active runs first");
        }
        const result = await client.query(`DELETE FROM ${kind}s WHERE owner_id=$1 AND id=$2`, [
          request.user.id,
          id,
        ]);
        if (!result.rowCount) throw notFound();
        await audit(client, request.user.id, `${kind}.deleted`, id);
      });
      return reply.code(204).send();
    });
  }
  api.get("/api/memory", async (request) => {
    const { q } = pageSchema.parse(request.query);
    return page<Memory>(
      app.db,
      `SELECT ${memoryColumns} FROM memory
      WHERE owner_id=$1 AND text ${like(app.db)} $2 ORDER BY updated_at DESC,id`,
      [request.user.id, `%${q}%`],
      request.query,
    );
  });
  api.get("/api/memory/:id", async (request) => {
    const { rows } = await app.db.query<Memory>(
      `SELECT ${memoryColumns} FROM memory WHERE owner_id=$1 AND id=$2`,
      [request.user.id, params.parse(request.params).id],
    );
    if (!rows[0]) throw notFound();
    return rows[0];
  });
  api.post("/api/memory", async (request, reply) => {
    const input = memorySchema.parse(request.body);
    assertSafeData(input);
    const { rows } = await app.db.query<Memory>(
      `INSERT INTO memory (owner_id,agent_id,automation_id,text)
      VALUES ($1,$2,$3,$4) RETURNING ${memoryColumns}`,
      [request.user.id, input.agentId, input.automationId, input.text],
    );
    return reply.code(201).send(rows[0]);
  });
  api.put("/api/memory/:id", async (request) => {
    const input = memorySchema.parse(request.body);
    assertSafeData(input);
    const { rows } = await app.db.query<Memory>(
      `UPDATE memory SET agent_id=$3,automation_id=$4,text=$5,updated_at=now()
      WHERE owner_id=$1 AND id=$2 RETURNING ${memoryColumns}`,
      [request.user.id, params.parse(request.params).id, input.agentId, input.automationId, input.text],
    );
    if (!rows[0]) throw notFound();
    return rows[0];
  });
  api.delete("/api/memory/:id", async (request, reply) => {
    const result = await app.db.query("DELETE FROM memory WHERE owner_id=$1 AND id=$2", [
      request.user.id,
      params.parse(request.params).id,
    ]);
    if (!result.rowCount) throw notFound();
    return reply.code(204).send();
  });
};
