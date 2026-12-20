import { Select } from "@fluentui/react-components";
import { useState } from "react";
import { Link } from "react-router-dom";
import { type ConnectionKind, connectionKind } from "../../shared/index.js";
import { api } from "../api";
import { usePage } from "../hooks";
import { services } from "./connections/config";
import { ConnectionGrid, ConnectionPage } from "./connections/Manager";

export default function Connections() {
  const [kind, setKind] = useState<ConnectionKind>();
  const page = usePage(["connections", "list", kind], (params, signal) =>
    api.connections.list({ ...params, kind }, signal),
  );
  return (
    <ConnectionPage
      title="Connections"
      description={
        <>
          Select a connection to test or manage it. Explore supported operations in{" "}
          <Link to="/connectors">Connectors</Link>.
        </>
      }
      refreshing={page.query.isFetching}
      refresh={() => page.query.refetch()}
    >
      <ConnectionGrid
        label="Connections"
        page={page}
        actions={
          <Select
            aria-label="Service type"
            value={kind ?? ""}
            onChange={(_, data) => {
              setKind(connectionKind.safeParse(data.value).data);
              page.setParams((previous) => ({ ...previous, offset: 0 }));
            }}
          >
            <option value="">All services</option>
            {connectionKind.options.map((item) => (
              <option key={item} value={item}>
                {services[item]}
              </option>
            ))}
          </Select>
        }
      />
    </ConnectionPage>
  );
}
