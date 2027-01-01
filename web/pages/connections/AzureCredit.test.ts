import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { type Connection, type Session, settingsSchema } from "../../../shared/index.js";
import { ModelPicker } from "../../ModelPicker";
import { SessionContext } from "../../session";
import { connectionPermissions } from "./config";

const user = { id: "viewer", name: "Viewer", admin: true, enabled: true, settings: settingsSchema.parse({}) };
const provider: Connection = {
  id: "managed",
  ownerId: user.id,
  name: "Managed account",
  kind: "azure",
  managed: true,
  status: "connected",
  config: { defaultModel: "team", memoryModel: "small" },
  visibility: "private",
  grants: [],
  lastSuccess: null,
  createdAt: "",
  updatedAt: "",
};
const azureDefault = { providerId: provider.id, model: "team" };

function picker(canViewAzureCredit: boolean, system = false) {
  const session: Session = {
    user,
    azureDefault,
    copilotEnabled: false,
    stravaEnabled: false,
    stravaWebEnabled: false,
    stravaWebTestTimeoutSeconds: 150,
    canViewAzureCredit,
  };
  const client = new QueryClient();
  client.setQueryData(["connections", "providers"], [provider]);
  client.setQueryData(["azureCredit", user.id], {
    monthlyUsd: 100,
    usedUsd: 125,
    remainingUsd: 0,
    checkedAt: "2026-01-09T00:00:00Z",
  });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        SessionContext.Provider,
        { value: session },
        createElement(
          MemoryRouter,
          null,
          createElement(ModelPicker, { system, onChange: () => assert.fail("Do not pin a fallback") }),
        ),
      ),
    ),
  );
}

test("managed Azure is a personal fallback, not a platform option or an implicit override", () => {
  const html = picker(false);
  assert.match(html, /Default: team/);
  assert.match(html, /Memory: small/);
  assert.match(html, /value="" selected="">Use default/);
  assert.doesNotMatch(picker(true, true), /Managed account|Azure credit|Default: team/);
});

test("an administrator can manage their own custom provider but not the managed environment copy", () => {
  assert.deepEqual(connectionPermissions(provider, user), { canManage: false, canEdit: false });
  assert.deepEqual(connectionPermissions({ ...provider, managed: false }, user), {
    canManage: true,
    canEdit: true,
  });
});

test("only a permitted viewer sees even cached credit and over-budget usage saturates the ring", () => {
  assert.doesNotMatch(picker(false), /Azure credit/);
  const html = picker(true);
  assert.match(html, /Azure credit.*remaining/);
  assert.match(html, /stroke-dasharray="100 100"/);
});
