import {
  FluentProvider,
  makeStyles,
  Toaster,
  tokens,
  webDarkTheme,
  webLightTheme,
} from "@fluentui/react-components";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { ApiFailure, api, basePath } from "./api";
import { Boundary } from "./Boundary";
import { useMedia } from "./media";
import { Shell } from "./Shell";
import { SessionContext } from "./session";
import { ErrorState, Loading, Panel } from "./surfaces";
import "./styles.css";

const client = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: (count, error) =>
        count < 1 && error instanceof ApiFailure && [0, 502, 504].includes(error.status),
    },
    mutations: { retry: false, gcTime: 0 },
  },
});

const useStyles = makeStyles({
  gate: {
    minHeight: "100dvh",
    backgroundColor: tokens.colorNeutralBackground2,
    display: "grid",
    placeItems: "center",
    padding: tokens.spacingHorizontalXL,
  },
  card: { width: "min(100%, 32rem)" },
});

function Application() {
  const styles = useStyles();
  const session = useQuery({
    queryKey: ["session"],
    queryFn: ({ signal }) => api.session(signal),
    refetchInterval: 60_000,
    staleTime: 0,
  });
  const user = session.data?.user;
  const preference = user?.settings.theme ?? "system";
  const systemDark = useMedia("(prefers-color-scheme: dark)");
  const dark = preference === "dark" || (preference === "system" && systemDark);
  useEffect(() => {
    document.documentElement.style.colorScheme = dark ? "dark" : "light";
  }, [dark]);

  const identity = !session.error && user?.enabled ? `${user.id}:${user.admin}` : undefined;
  const [scope, setScope] = useState<string>();
  useEffect(() => {
    if (scope === identity) return;
    // Never show a previous account's records when the proxy identity or role changes.
    client.removeQueries({ predicate: (query) => query.queryKey[0] !== "session" });
    client.getMutationCache().clear();
    setScope(identity);
  }, [identity, scope]);

  return (
    <FluentProvider theme={dark ? webDarkTheme : webLightTheme}>
      <Boundary>
        {session.data && identity && identity === scope ? (
          <SessionContext.Provider value={session.data}>
            <Toaster position="top-end" />
            <Shell />
          </SessionContext.Provider>
        ) : (
          <main className={styles.gate}>
            {session.error || user?.enabled === false ? (
              <Panel
                className={styles.card}
                title="Agent Automation"
                description="Check that you’re signed in through Authentik and have access to this workspace."
              >
                <ErrorState
                  error={session.error ?? new Error("This account is disabled. Contact an administrator.")}
                  onRetry={() => session.refetch()}
                />
              </Panel>
            ) : (
              <Loading label="Opening Agent Automation…" />
            )}
          </main>
        )}
      </Boundary>
    </FluentProvider>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Application root is missing");
createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <BrowserRouter basename={basePath || "/"}>
        <Application />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
