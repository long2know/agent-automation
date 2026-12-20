import { Badge, Body1Strong, Caption1, Select } from "@fluentui/react-components";
import { Link } from "react-router-dom";
import type { Agent, AgentStep, ToolDefinition } from "../../../shared/index.js";
import { allPages, api } from "../../api";
import { useResource, useSession } from "../../hooks";
import { ErrorState, FormField, ModelPicker, useUiStyles } from "../../ui";
import type { StepProps } from "./definitions";
import { Choice, TemplateField, useConnections, useEditorStyles } from "./Fields";

const permissions = { deny: "Denied", ask: "Ask first", read: "Read only", allow: "Allowed" };

function Permissions({ agent, tools }: { agent: Agent; tools: ToolDefinition[] }) {
  const ui = useUiStyles();
  const styles = useEditorStyles();
  const connections = useConnections(agent.tools.some((tool) => !!tool.connectionId));
  return (
    <div className={styles.section}>
      <div className={ui.row}>
        <Body1Strong>Tool permissions</Body1Strong>
        <Link to={`/agents?id=${agent.id}`} target="_blank" rel="noreferrer">
          Manage on agent profile
        </Link>
      </div>
      <Caption1 className={ui.muted}>
        Jobs inherit the agent’s current grants and limits. Unlisted tools are denied. {agent.maxToolCalls}{" "}
        tool calls maximum · {agent.delegates.length} permitted delegates.
      </Caption1>
      {!agent.tools.length && <span>No tool grants.</span>}
      {agent.tools.map((grant) => {
        const connection = connections.data?.find((c) => c.id === grant.connectionId);
        const definition = tools.find((t) => t.name === grant.name && t.connectionId === grant.connectionId);
        return (
          <div key={`${grant.name}:${grant.connectionId ?? ""}`} className={styles.compact}>
            <div className={ui.row}>
              <Badge appearance="outline">{permissions[grant.mode]}</Badge>
              {grant.name}
              {grant.connectionId && ` · ${connection?.name ?? "Connection unavailable"}`}
              {definition && <Caption1>{definition.effect}</Caption1>}
            </div>
            {grant.constraints && Object.keys(grant.constraints).length > 0 && (
              <Caption1>Required arguments: {JSON.stringify(grant.constraints)}</Caption1>
            )}
            {definition?.agentAllowed === false && (
              <Caption1>This operation cannot be used by an agent.</Caption1>
            )}
          </div>
        );
      })}
      {connections.error && <ErrorState error={connections.error} onRetry={() => connections.refetch()} />}
    </div>
  );
}

type Props = StepProps<AgentStep> & { agents: Agent[]; tools: ToolDefinition[] };

export function AgentFields({ step, change, error, variables, agents, tools }: Props) {
  const ui = useUiStyles();
  const { user } = useSession();
  const agent = agents.find((a) => a.id === step.agentId);
  const conversations = useResource(
    ["conversations", "automation-options"],
    (signal) => allPages(api.conversations.list, signal),
    { enabled: step.session === "conversation" && !!agent },
  );
  const options = conversations.data?.filter((conversation) => conversation.agentId === step.agentId);
  const inherited = agent?.model ?? user.settings.model;
  return (
    <>
      <FormField
        label="Agent"
        required
        error={error("agentId")}
        hint={
          !agents.some((a) => a.enabled) ? (
            <Link target="_blank" rel="noreferrer" to="/agents">
              Set up an agent
            </Link>
          ) : undefined
        }
      >
        <Select
          value={step.agentId}
          onChange={(_, data) => change({ agentId: data.value, conversationId: undefined })}
        >
          <option value="">Select an agent</option>
          {step.agentId && !agent && (
            <option disabled value={step.agentId}>
              Unavailable agent
            </option>
          )}
          {agents.map((a) => (
            <option key={a.id} value={a.id} disabled={!a.enabled}>
              {a.name}
              {!a.enabled && " · Disabled"}
            </option>
          ))}
        </Select>
      </FormField>
      <TemplateField
        label="Prompt"
        value={step.prompt}
        maxLength={64000}
        rows={6}
        variables={variables}
        placeholder="What should this agent do, and when should it report back?"
        hint="Use only authorized data. Never include credentials. Reference an assigned skill with {{skill:name}}."
        onChange={(prompt) => change({ prompt })}
        error={error("prompt")}
      />
      <Choice
        label="Session"
        value={step.session}
        choices={[
          ["fresh", "Fresh isolated session"],
          ["job", "Continue this job’s session"],
          ["agent", "Dedicated agent session"],
          ["conversation", "Selected conversation"],
        ]}
        onChange={(session) => change({ session, conversationId: undefined })}
      />
      {step.session === "conversation" && (
        <>
          <FormField
            label="Conversation"
            required
            error={error("conversationId")}
            hint={
              !agent
                ? "Choose an agent first."
                : options?.length === 0
                  ? "No conversations for this agent yet."
                  : undefined
            }
          >
            <Select
              value={step.conversationId ?? ""}
              disabled={!agent || conversations.isPending}
              onChange={(_, data) => change({ conversationId: data.value || undefined })}
            >
              <option value="">
                {agent && conversations.isPending ? "Loading…" : "Choose a conversation"}
              </option>
              {options?.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </Select>
          </FormField>
          {conversations.error && (
            <ErrorState error={conversations.error} onRetry={() => conversations.refetch()} />
          )}
        </>
      )}
      <Body1Strong>Model override</Body1Strong>
      <ModelPicker
        value={step.model}
        onChange={(model) => change({ model })}
        reasoning={step.reasoning}
        onReasoningChange={(reasoning) => change({ reasoning })}
      />
      {!step.model && (
        <Caption1 className={ui.muted}>
          {inherited
            ? `Inherits ${inherited.model} from ${agent?.model ? "the agent" : "your settings"}.`
            : "Uses an authorized system default if configured. Otherwise choose a model."}
        </Caption1>
      )}
      {agent && <Permissions agent={agent} tools={tools} />}
    </>
  );
}
