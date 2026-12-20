import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { trustedPeer } from "./auth.js";
import { databaseUrl, loadConfig } from "./config.js";
import { endpoint } from "./network.js";
import { createVault } from "./vault.js";

const env = {
  DATABASE_URL: "postgresql://db/automation",
  ENCRYPTION_KEYS: randomBytes(32).toString("base64"),
  TRUSTED_PROXIES: "192.0.2.0/28, 2001:db8::12",
  PUBLIC_ORIGIN: "https://app.example.test",
  ALLOWED_ORIGINS: "https://api.example.test:8443",
};

test("trust is limited to configured peers, including IPv4 mapped sockets", () => {
  const { trustedProxies } = loadConfig(env);
  assert.ok(trustedPeer("::ffff:192.0.2.15", trustedProxies));
  assert.ok(trustedPeer("::ffff:192.0.2.15", ["::ffff:192.0.2.0/120"]));
  assert.ok(!trustedPeer("::ffff:192.0.3.15", ["::ffff:192.0.2.0/120"]));
  assert.ok(trustedPeer("2001:db8:0::12", trustedProxies));
  assert.ok(!trustedPeer("192.0.2.16", trustedProxies));
  assert.ok(!trustedPeer(undefined, trustedProxies));
  for (const peer of ["", "0.0.0.0/0", "::/0", "::ffff:0.0.0.0/96", "proxy.example.test"]) {
    assert.throws(() => loadConfig({ ...env, TRUSTED_PROXIES: peer }));
  }
});

test("only the approved HTTPS origin can receive a stored connection credential", () => {
  const config = loadConfig(env);
  assert.equal(endpoint(config, "https://api.example.test:8443/mcp").pathname, "/mcp");
  for (const value of [
    "https://api.example.test",
    "https://api.example.test.other.test:8443",
    "https://user@api.example.test:8443",
    "https://api.example.test:8443/?token=example",
    "http://api.example.test:8443",
    "//api.example.test:8443",
  ]) {
    assert.throws(() => endpoint(config, value));
  }
});

test("sealing binds the connection identity and supports gradual key rotation", () => {
  const oldKey = randomBytes(32);
  const newKey = randomBytes(32);
  const credentials = { token: "synthetic-credential" };
  const old = createVault([oldKey]);
  const rotating = createVault([newKey, oldKey]);
  const sealed = old.seal("a:1", credentials);
  assert.notEqual(old.seal("a:1", credentials), sealed);
  assert.throws(() => rotating.open("b:1", sealed));
  assert.throws(() => rotating.open("a:2", sealed));
  assert.deepEqual(rotating.open("a:1", sealed), credentials);
  const fresh = rotating.seal("a:1", credentials);
  assert.deepEqual(createVault([newKey]).open("a:1", fresh), credentials);
  assert.throws(() => old.open("a:1", fresh));
});

test("Compose database credentials with URL delimiters remain one credential", () => {
  const password = "example:!#/?@%40%25";
  const url = new URL(
    databaseUrl({ PGHOST: "db", PGUSER: "automation", PGPASSWORD: password, PGDATABASE: "app" }),
  );
  assert.equal(url.host, "db:5432");
  assert.equal(decodeURIComponent(url.password), password);
  const ipv6 = databaseUrl({
    PGHOST: "2001:db8::1",
    PGUSER: "member",
    PGPASSWORD: password,
    PGDATABASE: "app",
  });
  assert.equal(new URL(ipv6).hostname, "[2001:db8::1]");
});
