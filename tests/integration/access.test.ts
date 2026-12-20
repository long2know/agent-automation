import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { rotateCredentials } from "../../server/connections.js";
import { createVault } from "../../server/vault.js";
import type {
  Audit,
  Automation,
  Connection,
  Dashboard,
  Execution,
  ManagedUser,
  Notification,
  Page,
  Session,
} from "../../shared/index.js";
import { azure, headers, providerKey, runNext, setup } from "./harness.js";

test("readiness fails closed on missing or invalid platform settings without disclosing configuration", async (t) => {
  const { app, api } = await setup(t);
  assert.equal((await api.inject("/ready")).statusCode, 200);
  await app.db.query(`UPDATE platform SET settings='{"concurrency":0}'`);
  assert.equal((await api.inject("/ready")).statusCode, 503);
  await app.db.query("DELETE FROM platform");
  assert.equal((await api.inject("/ready")).statusCode, 503);
  assert.equal((await api.inject("/health")).statusCode, 200);
});

test("a mounted API requires the configured Authentik peer and proxy secret and keeps writes origin-bound", async (t) => {
  const key = randomBytes(32).toString("base64");
  const { api } = await setup(t, undefined, {
    BASE_URL: "/apps/jobs/",
    REQUIRE_PROXY_SECRET: "true",
    PROXY_SECRET: key,
  });
  const url = "/apps/jobs/api/session";
  const trusted = { ...headers("alice"), "x-agent-automation-proxy-secret": key };
  const peer = { remoteAddress: "127.0.0.1", headers: trusted };
  assert.equal((await api.inject({ ...peer, url: "/api/session" })).statusCode, 404);
  assert.equal((await api.inject({ ...peer, url, remoteAddress: "192.0.2.100" })).statusCode, 403);
  assert.equal((await api.inject({ ...peer, url, headers: headers("alice") })).statusCode, 403);
  assert.equal(
    (
      await api.inject({
        ...peer,
        url,
        headers: { ...trusted, "x-agent-automation-proxy-secret": "x".repeat(key.length) },
      })
    ).statusCode,
    403,
  );
  const response = await api.inject({ ...peer, url });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.includes(key), false);
  const update = {
    ...peer,
    url: "/apps/jobs/api/settings",
    method: "PUT" as const,
    payload: { timezone: "UTC" },
  };
  assert.equal(
    (await api.inject({ ...update, headers: { ...trusted, origin: `${trusted.origin}/apps/jobs` } }))
      .statusCode,
    403,
  );
  assert.equal((await api.inject(update)).statusCode, 200);
});

test("path-only hosting binds each authenticated request to the proxy host, not forwarded or previous origins", async (t) => {
  const { api, app, alice } = await setup(t, undefined, {
    BASE_URL: "/agent-automation",
    PUBLIC_ORIGIN: "",
    ALLOW_STRAVA_API: "true",
    STRAVA_CLIENT_ID: "1234",
    STRAVA_CLIENT_SECRET: "synthetic-client",
  });
  const route = "/agent-automation/api";
  const publicHost = "portal.example.test:8443";
  const peer = {
    remoteAddress: "127.0.0.1",
    headers: {
      ...headers("alice"),
      host: publicHost,
      origin: `https://${publicHost}`,
      "x-forwarded-host": "other.example.test",
      "x-forwarded-proto": "http",
    },
  };
  const session = await api.inject({ ...peer, url: `${route}/session` });
  assert.equal(session.statusCode, 200);
  assert.equal(session.json<Session>().logoutUrl, `https://${publicHost}/outpost.goauthentik.io/sign_out`);
  const update = { ...peer, method: "PUT" as const, url: `${route}/settings`, payload: { timezone: "UTC" } };
  assert.equal((await api.inject(update)).statusCode, 200);
  for (const origin of [
    "https://other.example.test",
    "https://portal.example.test",
    `http://${publicHost}`,
    "null",
    "",
  ]) {
    assert.equal((await api.inject({ ...update, headers: { ...peer.headers, origin } })).statusCode, 403);
  }
  assert.equal((await api.inject({ ...update, remoteAddress: "192.0.2.1" })).statusCode, 403);
  assert.equal(
    (await api.inject({ ...update, headers: { ...peer.headers, host: `user@${publicHost}` } })).statusCode,
    403,
  );
  assert.equal(
    (await alice.get<Session>("/session")).logoutUrl,
    `${headers("alice").origin}/outpost.goauthentik.io/sign_out`,
  );

  const source = await alice.create<Connection>("/connections", {
    name: "Fixture",
    kind: "strava",
    config: { auth: "oauth" },
  });
  const auth = await api.inject({
    ...peer,
    method: "POST",
    url: `${route}/connections/${source.id}/authorize`,
  });
  assert.equal(auth.statusCode, 200);
  assert.equal(
    new URL(auth.json<{ url: string }>().url).searchParams.get("redirect_uri"),
    `https://${publicHost}${route}/fitness/strava/callback`,
  );

  const job = await alice.create<Automation>("/automations", {
    name: "History link",
    type: "workflow",
    steps: [{ kind: "transform", id: "test", value: {} }],
    notification: { policy: "always", template: "{{url}}" },
  });
  const run = await alice.run(job.id);
  await runNext(app);
  const inbox = await alice.get<Page<Notification>>("/notifications");
  assert.equal(inbox.items[0].message, `/agent-automation/history/${run.id}`);
});

test("Authentik identity follows the trusted UID, not the display name or a previous group", async (t) => {
  const { api, app, alice, bob, admin } = await setup(t);
  const session = { url: "/api/session", remoteAddress: "127.0.0.1" };
  assert.equal((await api.inject(session)).statusCode, 401);
  const untrusted = await api.inject({ ...session, remoteAddress: "192.0.2.1", headers: headers("admin") });
  assert.equal(untrusted.statusCode, 403);

  const { user } = await alice.get<Session>("/session");
  const other = await bob.get<Session>("/session");
  const renamed = await api.inject({
    ...session,
    headers: { ...headers("alice"), "x-authentik-name": other.user.name, "x-authentik-groups": "operators" },
  });
  const changed = renamed.json<Session>().user;
  assert.equal(changed.id, user.id);
  assert.notEqual(changed.id, other.user.id);
  assert.equal(changed.name, other.user.name);
  assert.equal(changed.admin, true);
  await alice.expect(403, "GET", "/admin/users");
  const users = await admin.get<Page<ManagedUser>>("/admin/users");
  assert.equal(users.total, 3);
  assert.ok(users.items.every((row) => !("settings" in row)));

  for (const override of [{ origin: "https://elsewhere.example.test" }, { "x-agent-automation": "" }]) {
    const write = await api.inject({
      method: "PUT",
      url: "/api/settings",
      remoteAddress: session.remoteAddress,
      headers: { ...headers("alice"), ...override },
      payload: { theme: "dark" },
    });
    assert.equal(write.statusCode, 403);
  }
  assert.deepEqual((await alice.get<Session>("/session")).user.settings, user.settings);
  const pending = await alice.post<Execution>(
    "/tools/run",
    { name: "example.echo", input: { text: "Hi" } },
    202,
  );
  await admin.put(`/admin/users/${user.id}`, { enabled: false });
  await alice.expect(403, "GET", "/session");
  assert.equal(await runNext(app), false);
  await admin.put(`/admin/users/${user.id}`, { enabled: true });
  assert.equal((await alice.execution(pending.id)).status, "cancelled");
});

test("a hidden webhook path stays encrypted through edits and deletion preserves delivery history", async (t) => {
  const { alice, app } = await setup(t);
  const origin = "https://models.example.test";
  const target = `${origin}/hooks/synthetic-private-path`;
  const channel = await alice.create<Connection>("/connections", {
    kind: "webhook",
    name: "Watch",
    config: { endpoint: target, auth: "none" },
  });
  assert.equal(channel.config.endpoint, origin);
  const route = `/connections/${channel.id.toUpperCase()}`;
  await alice.put(route, { kind: "webhook", name: "Edited", config: channel.config });
  const resolved = await app.connections.get(channel.ownerId, channel.id);
  assert.equal(resolved.config.endpoint, target);
  const { rows } = await app.db.query(
    "SELECT c.config,s.ciphertext FROM connections c JOIN credentials s ON c.id=s.connection_id WHERE c.id=$1",
    [channel.id],
  );
  assert.ok(!JSON.stringify(rows).includes("synthetic-private-path"));
  await app.notifications.send(app, {
    ownerId: channel.ownerId,
    channelId: channel.id,
    dedupKey: "history",
    message: "Activity",
  });
  await alice.expect(204, "DELETE", route);
  await alice.expect(404, "GET", route);
  await assert.rejects(app.connections.get(channel.ownerId, channel.id), { status: 404 });
  assert.equal(
    (await app.db.query("SELECT 1 FROM credentials WHERE connection_id=$1", [channel.id])).rowCount,
    0,
  );
  assert.equal(
    (await app.db.query("SELECT 1 FROM notifications WHERE channel_id=$1", [channel.id])).rowCount,
    1,
  );
  assert.deepEqual(await alice.get("/search?q=Edited"), []);
});

test("disconnect reserves the connection before provider revocation and cannot be undone by a stale edit", async (t) => {
  const { alice, app } = await setup(t);
  const saved = await alice.create<Connection>("/connections", azure);
  const route = `/connections/${saved.id}`;
  await alice.expect(400, "PUT", "/settings", { model: { providerId: saved.id, model: "unconfigured" } });
  const existing = await app.connections.get(saved.ownerId, saved.id);
  app.providers.disconnect = async () => {
    await alice.expect(409, "PUT", route, { ...azure, name: "Late change" });
    await alice.expect(409, "DELETE", route);
    await assert.rejects(app.connections.get(saved.ownerId, saved.id), { status: 409 });
    await assert.rejects(app.connections.update(existing, { apiKey: "late" }), { status: 409 });
  };
  const disconnected = await alice.post<Connection>(`${route}/disconnect`);
  assert.equal(disconnected.status, "disconnected");
  await assert.rejects(app.connections.get(saved.ownerId, saved.id), { code: "authorization_required" });
});

test("private credentials stay write-only through key rotation, restart and disconnect", async (t) => {
  const { alice, bob, admin, app, restart } = await setup(t);
  const saved = await alice.create<Connection>("/connections", azure);
  const path = `/connections/${saved.id}`;
  await bob.expect(404, "GET", path);
  await admin.expect(404, "GET", path);
  assert.equal((await bob.get<Page<Connection>>("/connections")).total, 0);
  assert.deepEqual(await bob.get("/search?q=provider"), []);

  const { rows } = await app.db.query<{ config: object; ciphertext: string }>(
    "SELECT config,ciphertext FROM connections JOIN credentials ON connection_id=id WHERE id=$1",
    [saved.id],
  );
  assert.ok(rows[0].ciphertext);
  assert.equal(JSON.stringify(rows).includes(providerKey), false);
  const audit = await admin.get<Page<Audit>>("/admin/audit");
  assert.ok(audit.items.some((event) => event.resourceId === saved.id));
  const responses = JSON.stringify([
    saved,
    await alice.get<Connection>(path),
    await alice.get<Page<Connection>>("/connections"),
    await alice.get<Dashboard>("/dashboard"),
    audit,
  ]);
  for (const hidden of [providerKey, rows[0].ciphertext, '"credentials"']) {
    assert.equal(responses.includes(hidden), false);
  }

  const nextKey = randomBytes(32);
  await rotateCredentials({ db: app.db, vault: createVault([nextKey, ...app.config.keys]) });
  const fresh = await restart([nextKey]);
  const authorized = await fresh.app.connections.get(saved.ownerId, saved.id);
  assert.equal(authorized.credentials.apiKey, providerKey);
  const disconnected = await fresh.alice.post<Connection>(`${path}/disconnect`);
  assert.equal(disconnected.status, "disconnected");
  await assert.rejects(fresh.app.connections.update(authorized, { apiKey: "late-refresh" }), { status: 409 });
  const secrets = await fresh.app.db.query("SELECT 1 FROM credentials WHERE connection_id=$1", [saved.id]);
  assert.equal(secrets.rowCount, 0);
});

test("shared and system providers require explicit, revocable use grants, never management rights", async (t) => {
  const { alice, bob, admin, app } = await setup(t);
  const { user } = await alice.get<Session>("/session");
  await alice.expect(403, "POST", "/connections", { ...azure, visibility: "shared" });
  await alice.expect(403, "POST", "/connections", {
    ...azure,
    config: { ...azure.config, endpoint: "https://not-approved.example.test" },
  });
  for (const visibility of ["shared", "system"]) {
    const input = { ...azure, visibility, grants: [user.id] };
    const saved = await admin.create<Connection>("/connections", input);
    const path = `/connections/${saved.id}`;
    assert.deepEqual(saved.grants, [user.id]);
    await bob.expect(404, "GET", path);
    await bob.expect(404, "GET", `${path}/models`);
    assert.deepEqual(await alice.get(`${path}/models`), azure.config.deployments);
    assert.deepEqual((await alice.get<Connection>(path)).grants, []);
    await alice.expect(404, "PUT", path, input);
    await alice.expect(403, "DELETE", path);
    await alice.expect(403, "POST", `${path}/disconnect`);
    const model = { providerId: saved.id, model: "standard" };
    await alice.put("/settings", { model });
    await admin.put(path, { ...input, grants: [], credentials: undefined });
    await alice.expect(404, "GET", path);
    await alice.expect(404, "PUT", "/settings", { model });
    await assert.rejects(app.connections.get(user.id, saved.id), { status: 404 });
  }
});
