import type { Connection } from "../../../shared/index.js";

export function selectable(connection: Connection) {
  return connection.status !== "disconnecting" && connection.status !== "disconnected";
}

export function available(connection: Connection, stravaEnabled: boolean, stravaWebEnabled: boolean) {
  if (!selectable(connection) || connection.status === "authorization") return false;
  if (connection.kind === "strava") {
    return (
      !!connection.config.accountId &&
      (connection.config.auth === "export" ||
        (connection.config.auth === "oauth" && stravaEnabled) ||
        (connection.config.auth === "web" && stravaWebEnabled))
    );
  }
  return connection.kind !== "endurain" || !!connection.config.accountId;
}

export function accountLabel(connection: Connection) {
  const auth =
    connection.kind === "strava"
      ? connection.config.auth === "web"
        ? "Website"
        : connection.config.auth === "oauth"
          ? "OAuth"
          : "Export"
      : "";
  return [connection.name, auth, connection.status].filter(Boolean).join(" · ");
}

export type AccountPair = { source: Connection; destination: Connection };
