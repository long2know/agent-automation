import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import Fastify from "fastify";
import { ZodError } from "zod";
import { type Approval, settingsSchema } from "../../shared/index.js";
import type { App, Delivery, RunContext } from "../core.js";
import { AppError, Suspension } from "../errors.js";
import { approve, registerApprovalRoutes } from "./index.js";

const owner = randomUUID();
const run = randomUUID();
const key = "review:turn:1:call:0";
const action = "records.update";
const details = { connectionId: randomUUID(), input: { count: 3 } };

function fixture() {
  const request = {
    id: randomUUID(),
    executionId: run,
    action,
    details,
    status: "pending" as Approval["status"],
    expiresAt: new Date(Date.now() + 90_000),
    createdAt: new Date(),
  };
  const calls: string[] = [];
  const sent: Delivery[] = [];
  const state = { created: false, overdue: false, active: true, wakeups: 0 };
  function respond(sql: string, args: unknown[]) {
    if (sql.includes("lease_token")) return [{ id: run }];
    if (sql.includes("AS matches")) {
      if (!state.created) return [];
      const matches = args[3] === action && isDeepStrictEqual(JSON.parse(String(args[4])), details);
      return [{ ...request, matches, overdue: state.overdue }];
    }
    if (sql.includes("INSERT INTO approvals")) {
      assert.deepEqual(args, [owner, run, key, action, JSON.stringify(details), 90]);
      state.created = true;
      return [request];
    }
    if (sql.includes("count(*) OVER()")) {
      assert.deepEqual(args, [owner, run, "%records%", "pending", 5, 0]);
      return [{ ...request, _total: 1 }];
    }
    if (sql.includes("FOR UPDATE OF e")) {
      return args[0] === owner && args[1] === request.id ? [{ id: run, active: state.active }] : [];
    }
    if (sql.includes("UPDATE approvals")) {
      assert.deepEqual(args.slice(0, 3), [owner, run, request.id]);
      if (request.status !== "pending") return [];
      request.status = state.overdue ? "expired" : args[3] === "approved" ? "approved" : "rejected";
      return [request];
    }
    if (sql.includes("UPDATE executions")) {
      assert.deepEqual(args, [owner, run]);
      state.wakeups++;
    }
    return [];
  }
  async function query(sql: string, args: unknown[] = []) {
    calls.push(sql);
    const rows = respond(sql, args);
    return { rows, rowCount: rows.length };
  }
  const client = { query, release() {} };
  const app = {
    db: { query, connect: async () => client },
    notifications: {},
  } as unknown as App;
  app.notifications.send = async (_, delivery, db) => {
    assert.equal(db, client);
    assert.equal(calls.at(-1)?.includes("INSERT INTO approvals"), true);
    sent.push(delivery);
  };
  const ctx = {
    app,
    signal: new AbortController().signal,
    run: {
      name: "Example",
      ownerId: owner,
      id: run,
      leaseToken: randomUUID(),
      spec: { approvalSeconds: 90 },
    },
  } as RunContext;
  return { ctx, request, state, sent, calls };
}

test("pending approvals commit with a single urgent notification and only authorize the exact proposal", async () => {
  const { ctx, calls, sent, request } = fixture();
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(approve(ctx, key, action, details), (error: unknown) => {
      assert.ok(error instanceof Suspension);
      assert.equal(error.reason, "approval");
      assert.equal(error.until, request.expiresAt);
      return true;
    });
    assert.equal(calls.at(-1), "COMMIT");
  }
  assert.deepEqual(sent, [
    {
      ownerId: owner,
      executionId: run,
      message: "Approval required for Example",
      dedupKey: `approval:${request.id}`,
      urgent: true,
    },
  ]);
  request.status = "approved";
  await approve(ctx, key, action, { input: { count: 3 }, connectionId: details.connectionId });
  await assert.rejects(approve(ctx, key, "records.delete", details), { code: "conflict" });
  await assert.rejects(approve(ctx, key, action, { ...details, input: { count: 4 } }), { code: "conflict" });
  await assert.rejects(approve(ctx, key, action, { ...details, connectionId: randomUUID() }), {
    code: "conflict",
  });
});

test("credential data is refused before persistence and notification failures roll back the request", async () => {
  const { ctx, calls } = fixture();
  await assert.rejects(approve(ctx, key, action, { input: { access_token: "synthetic" } }), {
    code: "invalid",
  });
  assert.equal(calls.length, 0);
  ctx.app.notifications.send = async () => {
    throw new Error("Outbox failed");
  };
  await assert.rejects(approve(ctx, key, action, details), /Outbox failed/);
  assert.equal(calls.at(-1), "ROLLBACK");
});

test("expiry is persisted before failing an unanswered request", async () => {
  const { ctx, calls, request, state } = fixture();
  state.created = true;
  state.overdue = true;
  await assert.rejects(approve(ctx, key, action, details), { code: "approval_expired", retryable: false });
  assert.equal(calls.at(-1), "COMMIT");
  assert.equal(request.status, "expired");
});

test("owner-only approval routes validate decisions, wake once, and resume with the recorded outcome", async (t) => {
  for (const status of ["approved", "rejected", "expired"]) {
    const { ctx, request, state, calls } = fixture();
    state.created = true;
    const api = Fastify();
    t.after(() => api.close());
    let user = owner;
    api.addHook("onRequest", async (req) => {
      req.user = { id: user, name: "Owner", admin: false, enabled: true, settings: settingsSchema.parse({}) };
    });
    api.setErrorHandler((error, _, reply) =>
      reply.code(error instanceof AppError ? error.status : error instanceof ZodError ? 400 : 500).send({}),
    );
    registerApprovalRoutes(api, ctx.app);
    const list = await api.inject(`/api/approvals?q=records&limit=5&status=pending&executionId=${run}`);
    assert.deepEqual(list.json(), { items: [JSON.parse(JSON.stringify(request))], total: 1 });
    const post = (approve: boolean | string) =>
      api.inject({ method: "POST", url: `/api/approvals/${request.id}`, payload: { approve } });
    assert.equal((await post("false")).statusCode, 400);
    user = randomUUID();
    assert.equal((await post(true)).statusCode, 404);
    user = owner;
    state.active = false;
    assert.equal((await post(true)).statusCode, 409);
    assert.equal(state.wakeups, 0);
    state.active = true;
    state.overdue = status === "expired";
    const reply = await post(status !== "rejected");
    assert.equal(reply.statusCode, state.overdue ? 409 : 200);
    assert.equal(calls.at(-1), "COMMIT");
    assert.equal(request.status, status);
    if (!state.overdue) assert.equal(reply.json().status, status);
    assert.equal((await post(false)).statusCode, 409);
    assert.equal(state.wakeups, 1);
    if (status === "approved") await approve(ctx, key, action, details);
    else
      await assert.rejects(approve(ctx, key, action, details), {
        code: `approval_${status}`,
        retryable: false,
      });
  }
});
