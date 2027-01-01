import type { UseFormReturn } from "react-hook-form";
import { z } from "zod";
import {
  type AzureApiMode,
  type Connection,
  type ConnectionConfig,
  type ConnectionInput,
  type ConnectionKind,
  type Credentials,
  connectionSchema,
  type User,
} from "../../../shared/index.js";

export { isProvider } from "../../../shared/index.js";

export const azureModes: Record<AzureApiMode, string> = {
  auto: "Automatic",
  responses: "Responses",
  "chat-completions": "Chat Completions",
  "chat-only": "Chat only (no tools)",
};

export const services: Record<ConnectionKind, string> = {
  azure: "Azure OpenAI",
  copilot: "GitHub Copilot",
  ollama: "Ollama",
  strava: "Strava",
  endurain: "Endurain",
  mcp: "MCP server",
  webhook: "Webhook",
};

type Auth = NonNullable<ConnectionConfig["auth"]>;

export const methods: Record<Auth, string> = {
  key: "API key",
  entra: "Microsoft Entra service principal",
  device: "GitHub device authorization",
  export: "User-supplied exports",
  oauth: "Sign in with Strava",
  web: "Strava website (email and password)",
  bearer: "Bearer token",
  none: "No authentication",
};

export const authentication: Record<ConnectionKind, Auth[]> = {
  azure: ["key", "entra"],
  copilot: ["device"],
  ollama: ["none"],
  strava: ["export", "oauth", "web"],
  endurain: ["key", "bearer"],
  mcp: ["none", "bearer"],
  webhook: ["none", "bearer"],
};

export function privatePath(kind: ConnectionKind) {
  return kind === "mcp" || kind === "webhook";
}

export function interactive(connection: Connection) {
  return connection.config.auth === "device" || connection.config.auth === "oauth";
}

export function connectionPermissions(connection: Connection, user: User) {
  const canManage = !connection.managed && connection.ownerId === user.id;
  const canEdit =
    canManage && connection.status !== "disconnecting" && (connection.visibility === "private" || user.admin);
  return { canManage, canEdit };
}

export function deployment() {
  return { id: "", tools: true, structured: false, reasoning: [] };
}

export function editable({ kind, name, config, visibility, grants }: Connection): ConnectionInput {
  return { kind, name, config, visibility, grants };
}

export function initialValues(
  kind: ConnectionKind,
  connection?: Connection,
  stravaEnabled = false,
  stravaWebEnabled = false,
): ConnectionInput {
  if (connection) {
    const input = editable(connection);
    if (privatePath(kind) && connection.status === "disconnected") {
      input.config = { ...input.config, endpoint: "" };
    }
    return input;
  }
  const config: ConnectionConfig = { auth: authentication[kind][0] };
  if (kind === "azure") {
    config.apiMode = "auto";
    config.apiVersion = "v1";
    config.deployments = [deployment()];
  }
  if (kind === "strava" && stravaWebEnabled) config.auth = "web";
  else if (kind === "strava" && stravaEnabled) config.auth = "oauth";
  if (kind === "endurain") config.endpoint = "https://fitness.long2know.com";
  if (kind === "mcp") config.enabledTools = [];
  const name = kind === "strava" || kind === "endurain" ? services[kind] : "";
  return { kind, name, config, visibility: "private", grants: [] };
}

export function secretFields(kind: ConnectionKind, auth?: Auth) {
  if (kind === "strava" && auth === "web")
    return [
      { key: "email", label: "Strava email" },
      { key: "password", label: "Strava password" },
    ];
  if (auth === "entra") {
    return [
      { key: "tenantId", label: "Tenant ID" },
      { key: "clientId", label: "Application (client) ID" },
      { key: "clientSecret", label: "Client secret" },
    ];
  }
  if (auth === "key") return [{ key: kind === "azure" ? "apiKey" : "token", label: "API key" }];
  if (auth === "bearer") return [{ key: "token", label: "Bearer token" }];
  return [];
}

export function canKeepSecrets(previous?: Connection, auth?: Auth) {
  return !!previous && previous.status !== "disconnected" && previous.config.auth === auth;
}

function endpointError(
  kind: ConnectionKind,
  { endpoint, apiVersion }: ConnectionConfig,
  previous?: Connection,
) {
  if (!endpoint || !URL.canParse(endpoint)) return "Enter the service URL.";
  const url = new URL(endpoint);
  if (!/^https:\/\//i.test(endpoint) || url.username || url.password || /[\s\\?#]/.test(endpoint)) {
    return "Use HTTPS without embedded credentials, a query or a fragment.";
  }
  if (privatePath(kind) && previous && url.origin !== previous.config.endpoint) {
    return "Use the original service origin or add a new connection.";
  }
  if (kind === "endurain" && !/^\/(api\/v1\/?)?$/.test(url.pathname)) {
    return "Use the Endurain server origin.";
  }
  if (kind === "azure" && url.pathname !== "/") {
    if (!/^\/openai\/v1\/?$/.test(url.pathname) || (apiVersion && !["v1", "preview"].includes(apiVersion))) {
      return "Use the Azure resource origin, not a deployment URL.";
    }
  }
}

export function endurainKeySettings(endpoint?: string) {
  if (!endpoint || endpointError("endurain", { endpoint })) return undefined;
  return new URL("/settings/security?tab=sessions", endpoint).href;
}

export function editorSchema(previous?: Connection) {
  return connectionSchema.transform((input, ctx): ConnectionInput => {
    const { config, kind } = input;
    const invalid = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });

    if (!config.auth || !authentication[kind].includes(config.auth)) {
      invalid(["config", "auth"], "Choose a supported authentication method.");
    }
    if (kind !== "strava" && kind !== "copilot") {
      const error = endpointError(kind, config, previous);
      if (error) invalid(["config", "endpoint"], error);
    }
    if ((kind === "endurain" || config.auth === "export") && !config.accountId) {
      invalid(["config", "accountId"], "Enter a stable account ID.");
    }
    if (kind === "azure") {
      if (!config.deployments?.length) invalid(["config", "deployments"], "Add an Azure deployment.");
      if (config.apiVersion && !/^(v1|preview|\d{4}-\d\d-\d\d(-preview)?)$/.test(config.apiVersion)) {
        invalid(["config", "apiVersion"], "Use v1, preview, YYYY-MM-DD or YYYY-MM-DD-preview.");
      }
      const names = new Set<string>();
      config.deployments?.forEach(({ id }, index) => {
        if (!/^\w[\w.-]*$/.test(id) || names.has(id)) {
          invalid(["config", "deployments", index, "id"], "Enter a distinct Azure deployment name.");
        }
        names.add(id);
      });
      if (config.defaultModel && !names.has(config.defaultModel)) delete config.defaultModel;
      if (config.memoryModel && !names.has(config.memoryModel)) delete config.memoryModel;
    }

    // A partial Entra rotation would replace the entire encrypted credential record.
    const fields = secretFields(kind, config.auth);
    const replacing =
      !canKeepSecrets(previous, config.auth) || fields.some(({ key }) => input.credentials?.[key]);
    const credentials: Credentials = {};
    if (replacing) {
      for (const { key, label } of fields) {
        const value = input.credentials?.[key];
        const path = ["credentials", key];
        if (!value?.trim()) invalid(path, `${label} is required.`);
        else if ((key === "tenantId" || key === "clientId") && !z.guid().safeParse(value).success) {
          invalid(path, "Enter a GUID.");
        } else if (key === "email" && !z.email().max(254).safeParse(value).success) {
          invalid(path, "Enter your Strava email address.");
        } else if (key === "password" && value.length > 1024) {
          invalid(path, "Use at most 1,024 characters.");
        } else if (!["email", "password", "clientSecret"].includes(key) && !/^[!-~]+$/.test(value)) {
          invalid(path, "Use only the credential, without spaces or a header prefix.");
        } else credentials[key] = value;
      }
    }
    return { ...input, credentials: Object.keys(credentials).length ? credentials : undefined };
  });
}

export type EditorForm = UseFormReturn<z.input<typeof connectionSchema>, unknown, ConnectionInput>;
