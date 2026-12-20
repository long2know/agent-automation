import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import ipaddr from "ipaddr.js";
import { settingsSchema, type User } from "../shared/index.js";
import { isLoopbackHost } from "./config.js";
import type { App } from "./core.js";
import { AppError, forbidden } from "./errors.js";
import { syncAzure } from "./managed.js";

export function trustedPeer(remote: string | undefined, proxies: string[]): boolean {
  if (!remote || !ipaddr.isValid(remote)) return false;
  const peer = ipaddr.process(remote);
  return proxies.some((proxy) => {
    if (!proxy.includes("/")) return ipaddr.process(proxy).toNormalizedString() === peer.toNormalizedString();
    const [network, bits] = ipaddr.parseCIDR(proxy);
    if (network instanceof ipaddr.IPv6 && network.isIPv4MappedAddress()) {
      return bits > 96 && peer.kind() === "ipv4" && peer.match(network.toIPv4Address(), bits - 96);
    }
    return network.kind() === peer.kind() && peer.match(network, bits);
  });
}

function header(request: FastifyRequest, key: string): string {
  const value = request.headers[key];
  return typeof value === "string" ? value.trim() : "";
}

export function requireAdmin(user: User): void {
  if (!user.admin) throw forbidden();
}

// The trusted TLS proxy sets Host to its validated public authority. Never
// derive the expected write origin from Origin or client forwarding headers.
function proxyOrigin(request: FastifyRequest): string {
  const host = request.headers.host;
  if (!host || host.length > 512 || !/^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::\d{1,5})?$/i.test(host))
    throw forbidden();
  const url = URL.parse(`https://${host}`);
  if (!url) throw forbidden();
  if (isLoopbackHost(url.hostname) && request.protocol === "http") return new URL(`http://${host}`).origin;
  return url.origin;
}

export function protect(api: FastifyInstance, app: App): void {
  api.decorateRequest("user");
  api.decorateRequest("publicOrigin");
  api.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!trustedPeer(request.raw.socket.remoteAddress, app.config.trustedProxies)) throw forbidden();
    const supplied = request.headers["x-agent-automation-proxy-secret"];
    if (app.config.requireProxySecret || supplied !== undefined) {
      const expected = app.config.proxySecret;
      if (
        !expected ||
        typeof supplied !== "string" ||
        Buffer.byteLength(supplied) !== Buffer.byteLength(expected) ||
        !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
      )
        throw forbidden();
    }
    request.publicOrigin = app.config.publicOrigin ?? proxyOrigin(request);
    if (
      !["HEAD", "GET"].includes(request.method) &&
      (request.headers.origin !== request.publicOrigin || request.headers["x-agent-automation"] !== "1")
    ) {
      throw forbidden();
    }
    const uid = header(request, "x-authentik-uid");
    if (!uid || uid.length > 256 || /[\s,]/.test(uid)) {
      throw new AppError(401, "unauthenticated", "Sign in through the Authentik proxy");
    }
    const name = header(request, "x-authentik-name") || header(request, "x-authentik-username") || "Member";
    const admin = header(request, "x-authentik-groups")
      .split("|")
      .map((s) => s.trim())
      .includes(app.config.adminGroup);
    const { rows } = await app.db.query<User>(
      `INSERT INTO users (uid,name,admin) VALUES ($1,$2,$3)
       ON CONFLICT (uid) DO UPDATE SET name=excluded.name,admin=excluded.admin,last_seen=now()
       RETURNING id,name,admin,enabled,settings`,
      [uid, name.slice(0, 160), admin],
    );
    const user = rows[0];
    if (!user.enabled) throw new AppError(403, "disabled", "This account has been disabled");
    await syncAzure(app, user, uid);
    request.user = { ...user, settings: settingsSchema.parse(user.settings) };
  });
}
