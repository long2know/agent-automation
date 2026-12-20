import { Button, Link, MessageBar, MessageBarBody, Spinner, Title2 } from "@fluentui/react-components";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { z } from "zod";
import type { Connection, DeviceCode } from "../../../shared/index.js";
import { api } from "../../api";
import { useSession } from "../../hooks";
import { ErrorState, Panel, Time, useUiStyles } from "../../ui";
import { refreshConnections } from "./refresh";

const challenge = z.object({
  verificationUri: z.literal("https://github.com/login/device"),
  userCode: z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
  expiresAt: z.iso.datetime(),
  interval: z.int().positive(),
});

type Attempt =
  | { id: string; phase: "starting" | "authorized" }
  | { id: string; phase: "waiting"; code: DeviceCode }
  | { id: string; phase: "error"; error: unknown };

export function useAuthorization(activeId?: string) {
  const client = useQueryClient();
  const [attempt, setAttempt] = useState<Attempt>();
  const pending = useRef<{ id: string; controller: AbortController } | undefined>(undefined);
  const stop = useCallback(() => {
    pending.current?.controller.abort();
    pending.current = undefined;
    setAttempt(undefined);
  }, []);

  useEffect(() => () => pending.current?.controller.abort(), []);
  useEffect(() => {
    if (pending.current && pending.current.id !== activeId) stop();
  }, [activeId, stop]);

  // Start only on an explicit user action. Neither the OAuth URL nor the device challenge enters a cache.
  async function start({ id, kind }: Connection) {
    stop();
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = { id, controller };
    setAttempt({ id, phase: "starting" });
    try {
      if (kind === "strava") {
        const { url } = await api.connections.authorize(id, signal);
        const next = new URL(url);
        if (
          next.origin !== "https://www.strava.com" ||
          next.pathname !== "/oauth/authorize" ||
          next.username ||
          next.password
        ) {
          throw new Error("Unexpected Strava authorization destination.");
        }
        if (!signal.aborted) window.location.assign(next.href);
        return;
      }
      const result = challenge.safeParse(await api.connections.device(id, signal));
      if (!result.success) throw new Error("GitHub returned an invalid device challenge.");
      if (!signal.aborted) setAttempt({ id, phase: "waiting", code: result.data });
    } catch (error) {
      if (!signal.aborted) setAttempt({ id, phase: "error", error });
    }
  }

  useEffect(() => {
    if (attempt?.phase !== "waiting" || attempt.id !== activeId) return;
    const { id, code } = attempt;
    const controller = new AbortController();
    const { signal } = controller;
    const expires = Date.parse(code.expiresAt);
    let timer: number;
    function schedule(seconds: number) {
      timer = window.setTimeout(poll, Math.min(Math.max(1, seconds) * 1000, expires - Date.now()));
    }
    async function poll() {
      try {
        if (Date.now() >= expires) throw new Error("The GitHub code expired. Start authorization again.");
        const result = await api.connections.poll(id, signal);
        if (signal.aborted) return;
        if (result.status === "pending") {
          schedule(z.int().positive().safeParse(result.interval).data ?? code.interval);
          return;
        }
        if (result.status !== "authorized") throw new Error("GitHub did not confirm authorization.");
        setAttempt({ id, phase: "authorized" });
        void refreshConnections(client);
      } catch (error) {
        if (!signal.aborted) {
          setAttempt({ id, phase: "error", error });
          void refreshConnections(client);
        }
      }
    }
    schedule(code.interval);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [attempt, activeId, client]);

  const current = attempt?.id === activeId ? attempt : undefined;
  return { current, start, stop, busy: current?.phase === "starting" || current?.phase === "waiting" };
}

export type AuthorizationFlow = ReturnType<typeof useAuthorization>;

export function Authorization({ connection, flow }: { connection: Connection; flow: AuthorizationFlow }) {
  const ui = useUiStyles();
  const { copilotEnabled, stravaEnabled } = useSession();
  const [params] = useSearchParams();
  const { current } = flow;
  const github = connection.kind === "copilot";
  if (current?.phase === "starting") return <Spinner label="Starting authorization…" size="small" />;
  if (current?.phase === "waiting") {
    const { code } = current;
    return (
      <Panel title="Activate GitHub Copilot">
        <div aria-live="polite">
          Enter this code only at{" "}
          <Link href={code.verificationUri} target="_blank" rel="noopener noreferrer">
            {code.verificationUri}
          </Link>{" "}
          in a new tab. Check the app and account before approving. Never share the code.
          <div>
            <Title2>{code.userCode}</Title2>
          </div>
        </div>
        <div>
          Keep this drawer open. We’ll check automatically until <Time value={code.expiresAt} />. Disconnect
          to remove a pending grant.
        </div>
        <div className={ui.row}>
          <Spinner size="tiny" label="Waiting for GitHub…" />
          <Button onClick={flow.stop}>Stop waiting</Button>
        </div>
      </Panel>
    );
  }
  if (github && copilotEnabled && (current?.phase === "authorized" || connection.status === "connected")) {
    return (
      <MessageBar intent="success">
        <MessageBarBody>
          GitHub authorized. Model availability depends on your Copilot plan and organization policy.
          Disconnect before changing accounts.
        </MessageBarBody>
      </MessageBar>
    );
  }
  if (github ? !copilotEnabled : !stravaEnabled) {
    return (
      <MessageBar intent="warning">
        <MessageBarBody>
          {github
            ? "GitHub device authorization is not configured. Contact your operator."
            : "Strava OAuth is disabled. Use a separate connection for exports."}
        </MessageBarBody>
      </MessageBar>
    );
  }
  return (
    <>
      {!github && params.get("strava") === "denied" ? (
        <MessageBar intent="warning">
          <MessageBarBody>
            Strava authorization was not completed. Connect again and allow access to all your activities,
            including private activities.
          </MessageBarBody>
        </MessageBar>
      ) : !github && connection.status === "connected" ? (
        <MessageBar intent="success">
          <MessageBarBody>Strava connected. Scheduled jobs renew access automatically.</MessageBarBody>
        </MessageBar>
      ) : null}
      {current?.phase === "error" && <ErrorState error={current.error} />}
      <div className={ui.row}>
        <Button
          appearance={connection.status === "connected" ? "secondary" : "primary"}
          onClick={() => flow.start(connection)}
        >
          {github
            ? "Start device authorization"
            : connection.config.accountId
              ? "Reauthorize Strava"
              : "Connect with Strava"}
        </Button>
      </div>
    </>
  );
}
