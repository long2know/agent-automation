import { Link, useLocation } from "react-router-dom";
import { api } from "../api";
import { useResource, useSession } from "../hooks";
import { QueryState } from "../ui";
import { AzureCreditIndicator } from "./connections/AzureCredit";
import { isProvider } from "./connections/config";
import { ConnectionGrid, ConnectionPage } from "./connections/Manager";
import { DefaultModel, ModelBrowser, ModelUsage } from "./connections/Models";

export default function Providers() {
  const models = useLocation().pathname === "/models";
  const { timezone } = useSession().user.settings;
  const dashboard = useResource(["dashboard", timezone], api.dashboard);
  return (
    <ConnectionPage
      title={models ? "Models" : "AI Providers"}
      providersOnly
      actions={<AzureCreditIndicator />}
      description={
        models ? (
          <>
            Discover models and set your default. Manage connections in{" "}
            <Link to="/providers">AI Providers</Link>.
          </>
        ) : (
          <>
            Select a provider to test or manage access. Discover and choose <Link to="/models">models</Link>.
          </>
        )
      }
      refreshing={dashboard.isFetching}
      refresh={() => dashboard.refetch()}
    >
      <QueryState query={dashboard}>
        {(data) => {
          const providers = data.connections.filter((connection) => isProvider(connection.kind));
          return (
            <>
              {models ? (
                <ModelBrowser providers={providers} />
              ) : (
                <ConnectionGrid label="Providers" items={providers} />
              )}
              <DefaultModel providers={providers} />
              <ModelUsage dashboard={data} />
            </>
          );
        }}
      </QueryState>
    </ConnectionPage>
  );
}
