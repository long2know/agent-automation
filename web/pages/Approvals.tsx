import { Button, Caption1, Select } from "@fluentui/react-components";
import { CheckmarkRegular, DismissRegular } from "@fluentui/react-icons";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { Approval } from "../../shared/index.js";
import { api } from "../api";
import { useAction, usePage } from "../hooks";
import { ConfirmDialog, Grid, Page, StatusBadge, Time, useUiStyles } from "../ui";

const statuses: Approval["status"][] = ["pending", "approved", "rejected", "expired"];
type Decision = { request: Approval; approve: boolean };

function Proposal({ request }: { request: Approval }) {
  const ui = useUiStyles();
  return (
    <div className={ui.stack}>
      <strong>{request.action}</strong>
      <pre className={ui.code}>{JSON.stringify(request.details, null, 2)}</pre>
      <Caption1>
        Expires <Time value={request.expiresAt} />
      </Caption1>
    </div>
  );
}

export function ApprovalQueue({ executionId }: { executionId?: string }) {
  const [status, setStatus] = useState<Approval["status"] | undefined>("pending");
  const [decision, setDecision] = useState<Decision>();
  const page = usePage(
    ["approvals", status, executionId],
    (p, s) => api.approvals.list({ ...p, status, executionId }, s),
    { refetchInterval: 5000 },
  );
  const submit = useAction(
    ({ request, approve }: Decision) => api.approvals.decide(request.id, approve),
    ["approvals", "executions", "dashboard", "notifications"],
    "Decision recorded",
  );
  const ui = useUiStyles();
  function decide(request: Approval, approve: boolean) {
    submit.reset();
    setDecision({ request, approve });
  }
  return (
    <>
      <Grid
        label="Approval requests"
        page={page}
        empty={status === "pending" ? "No requests need your approval." : "No matching requests."}
        actions={
          !executionId && (
            <Select
              aria-label="Decision status"
              value={status ?? ""}
              onChange={(_, data) => {
                setStatus(statuses.find((item) => item === data.value));
                page.setParams((p) => ({ ...p, offset: 0 }));
              }}
            >
              <option value="">All decisions</option>
              {statuses.map((value) => (
                <option key={value} value={value}>
                  {value[0].toUpperCase() + value.slice(1)}
                </option>
              ))}
            </Select>
          )
        }
        columns={[
          {
            key: "action",
            label: "Operation",
            value: (r) => r.action,
            interactive: true,
            render: (r) => (
              <details>
                <summary>{r.action}</summary>
                <pre className={ui.code}>{JSON.stringify(r.details, null, 2)}</pre>
              </details>
            ),
          },
          {
            key: "created",
            label: "Requested",
            value: (r) => r.createdAt,
            render: (r) => <Time value={r.createdAt} />,
          },
          {
            key: "expires",
            label: "Expires",
            value: (r) => r.expiresAt,
            render: (r) => <Time value={r.expiresAt} />,
          },
          {
            key: "status",
            label: "Status",
            value: (r) => r.status,
            render: (r) => <StatusBadge status={r.status} />,
          },
          {
            key: "run",
            label: "Execution",
            interactive: true,
            hidden: !!executionId,
            render: (r) => <Link to={`/history/${r.executionId}`}>View run</Link>,
          },
          {
            key: "actions",
            label: "Decision",
            interactive: true,
            render: (r) =>
              r.status === "pending" ? (
                <div className={ui.row}>
                  <Button
                    size="small"
                    appearance="primary"
                    icon={<CheckmarkRegular />}
                    onClick={() => decide(r, true)}
                  >
                    Approve
                  </Button>
                  <Button size="small" icon={<DismissRegular />} onClick={() => decide(r, false)}>
                    Reject
                  </Button>
                </div>
              ) : (
                "Decided"
              ),
          },
        ]}
      />
      {decision && (
        <ConfirmDialog
          open
          title={decision.approve ? "Approve this exact action?" : "Reject this action?"}
          message={<Proposal request={decision.request} />}
          error={submit.error}
          busy={submit.isPending}
          confirmLabel={decision.approve ? "Approve once" : "Reject action"}
          onCancel={() => setDecision(undefined)}
          onConfirm={() => submit.mutate(decision, { onSuccess: () => setDecision(undefined) })}
        />
      )}
    </>
  );
}

export default function Approvals() {
  return (
    <Page
      title="Approvals"
      description="Review the operation and its inputs before granting one-time permission. Rejection stops the run."
    >
      <ApprovalQueue />
    </Page>
  );
}
