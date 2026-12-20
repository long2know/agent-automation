import type { Notification } from "../../shared/index.js";
import type { App } from "../core.js";
import { AppError, authorization, conflict, invalid } from "../errors.js";
import { endpoint, request } from "../network.js";

const WEBHOOK_TIMEOUT_MS = 30_000;

export interface PendingDelivery extends Pick<Notification, "id" | "channelId" | "message"> {
  ownerId: string;
  channelRevision: number | null;
}

export function notificationText(value: string): string {
  return value
    .replaceAll("\0", "")
    .replace(/\b(Bearer|Basic)\s+\S+/gi, "$1 [redacted]")
    .replace(
      /(["']?(?:password|secret|token|api[-_]?key|authorization|cookie)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi,
      "$1[redacted]",
    )
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@")
    .trim()
    .slice(0, 16000)
    .toWellFormed();
}

function retryAfter(value: string | null) {
  if (!value) return;
  const seconds = /^\d+$/.test(value) ? Number(value) : (Date.parse(value) - Date.now()) / 1000;
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined;
}

export async function webhook(
  app: App,
  { ownerId, channelId, channelRevision, id, message }: PendingDelivery,
  signal: AbortSignal,
): Promise<void> {
  if (!channelId || channelRevision == null) throw conflict("Missing approved webhook destination");
  // Resolve again at dispatch: grants, account status, operator approvals and tokens can all change.
  const channel = await app.connections.get(ownerId, channelId, "webhook");
  if (channel.accessRevision !== channelRevision) throw conflict("Webhook access changed");
  if (channel.kind !== "webhook" || !channel.config.endpoint) throw invalid("Choose a webhook connection");
  const url = endpoint(app.config, channel.config.endpoint);
  const token = channel.credentials.token;
  if (
    channel.status === "disconnecting" ||
    channel.status === "disconnected" ||
    channel.status === "authorization" ||
    (channel.config.auth && !["none", "bearer"].includes(channel.config.auth)) ||
    (channel.config.auth === "bearer" && !token)
  ) {
    throw authorization("Reconnect the notification channel");
  }
  const headers = new Headers({ "Content-Type": "application/json", "Idempotency-Key": id });
  if (token && channel.config.auth !== "none") {
    if (/\s/.test(token)) throw invalid("Invalid webhook authorization");
    headers.set("Authorization", `Bearer ${token}`);
  }
  let text = message.replaceAll(channel.config.endpoint, "[redacted]");
  for (const secret of Object.values(channel.credentials)) {
    if (secret) text = text.replaceAll(secret, "[redacted]");
  }
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(WEBHOOK_TIMEOUT_MS)]);
  const response = await request(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ message: notificationText(text) }),
    signal: deadline,
  });
  // A 2xx acknowledges delivery. Do not retry a successful side effect if discarding the body fails.
  void response.body?.cancel().catch(() => {
    app.log.warn({ notificationId: id }, "Could not discard webhook response");
  });
  if (!response.ok) {
    throw new AppError(
      response.status,
      "webhook_response",
      `Webhook returned HTTP ${response.status}`,
      retryAfter(response.headers.get("retry-after")),
    );
  }
}
