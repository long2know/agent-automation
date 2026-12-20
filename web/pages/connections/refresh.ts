import type { QueryClient } from "@tanstack/react-query";

export const connectionKeys = ["connections", "dashboard", "models", "tools", "search", "admin"];

export function refreshConnections(client: QueryClient) {
  return Promise.all(connectionKeys.map((key) => client.invalidateQueries({ queryKey: [key] })));
}
