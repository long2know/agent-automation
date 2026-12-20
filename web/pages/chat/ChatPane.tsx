import {
  Button,
  Caption1,
  MessageBar,
  MessageBarBody,
  makeStyles,
  Select,
  Subtitle1,
  tokens,
} from "@fluentui/react-components";
import { BotSparkleRegular, DeleteRegular } from "@fluentui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { Agent, ChatResponse, Conversation, Message } from "../../../shared/index.js";
import { api } from "../../api";
import { useAction, useExecutionDetail, useSession } from "../../hooks";
import { EmptyState, Loading, Panel, QueryState, useUiStyles } from "../../ui";
import { AzureCreditIndicator } from "../connections/AzureCredit";
import { Activity } from "./Activity";
import { Composer, ModelOptions, type Overrides } from "./Composer";
import { Older, useHistory } from "./history";
import { MessageCard } from "./Message";
import { type ChatSearchState, SearchOptions, useChatSearch } from "./SearchOptions";
import { searchLabels } from "./search";

const useStyles = makeStyles({
  pane: { minHeight: 0, overflowY: "auto" },
  agent: { minWidth: 0, maxWidth: "min(100%, 18rem)", flex: "1 1 10rem" },
  end: { marginInlineStart: "auto" },
  feed: {
    flex: 1,
    minHeight: "9rem",
    overflowY: "auto",
    padding: tokens.spacingHorizontalXS,
    borderTop: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
  },
  messages: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
    maxWidth: "58rem",
    marginInline: "auto",
    paddingBlock: tokens.spacingVerticalM,
  },
  title: {
    display: "block",
    margin: 0,
    minWidth: 0,
    flex: 1,
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
    overflow: "hidden",
  },
  welcome: {
    minHeight: "100%",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    textAlign: "center",
    padding: tokens.spacingHorizontalL,
    gap: tokens.spacingVerticalS,
    overflowWrap: "anywhere",
    maxWidth: "40rem",
    marginInline: "auto",
  },
  bot: { fontSize: tokens.fontSizeHero900, color: tokens.colorBrandForeground1 },
});

// Only the first send, which changes the route from /chat to /chat/:id, carries
// the opt-in across a remount. A new or reopened chat starts with search off.
export type ChatStart = ChatResponse & { search?: ChatSearchState };

type Props = {
  agents: Agent[];
  requestedAgent: string | null;
  conversation?: Conversation;
  initial?: ChatStart;
  announce: (reply?: Message) => void;
  onStarted: (turn: ChatStart) => void;
  onDelete: (conversation: Conversation) => void;
};

export function ChatPane({
  agents,
  requestedAgent,
  conversation,
  initial,
  announce,
  onStarted,
  onDelete,
}: Props) {
  const styles = useStyles();
  const ui = useUiStyles();
  const { user, azureDefault } = useSession();
  const feed = useRef<HTMLElement>(null);
  const follow = useRef(true);
  const transcript = useRef<HTMLDivElement>(null);
  const client = useQueryClient();
  const conversationId = conversation?.id;
  const [selected, setSelected] = useState(requestedAgent ?? agents.find((a) => a.enabled)?.id);
  const agent = agents.find((a) => a.id === (conversation?.agentId ?? selected));
  const [selection, setSelection] = useState<Overrides>();
  const overrides = selection ?? {
    model: conversation?.model ?? undefined,
    reasoning: conversation?.reasoning ?? undefined,
  };
  const inherited = agent?.model ?? user.settings.model;
  const model = overrides.model ?? inherited ?? azureDefault;
  const search = useChatSearch(agent, model, initial?.search);
  const send = useAction(api.chat, ["conversations", "messages", "executions", "dashboard"]);
  const messages = useHistory(
    ["messages", conversationId],
    (params, signal) => api.conversations.messages(conversationId ?? "", params, signal),
    30,
    !!conversationId,
  );
  const latest = messages.items[0];
  const answered = latest?.role === "assistant";
  const executionId = (latest ? latest.executionId : initial?.executionId) ?? "";
  const run = useExecutionDetail(executionId);
  const pending = !!executionId && !run.data?.finishedAt;
  const blocked = pending || (!!conversationId && !messages.query.data);
  const lastMessage = useRef<string | null | undefined>(undefined);

  // The initial page is history, except when our newly submitted turn already has its reply.
  useEffect(() => {
    if (conversationId && !messages.query.data) return;
    const current = latest?.id ?? null;
    if (current === lastMessage.current) return;
    const fresh =
      lastMessage.current !== undefined || (initial && initial.executionId === latest?.executionId);
    lastMessage.current = current;
    announce(fresh && latest?.role === "assistant" ? latest : undefined);
  }, [announce, conversationId, initial, latest, messages.query.data]);

  useLayoutEffect(() => {
    const viewport = feed.current;
    const content = transcript.current;
    if (!conversationId || !viewport || !content) return;
    const bottom = () => {
      if (follow.current) viewport.scrollTop = viewport.scrollHeight;
    };
    bottom();
    const observer = new ResizeObserver(bottom);
    observer.observe(content);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [conversationId]);

  // A fast run can finish between the messages and execution reads, before SSE is needed.
  useEffect(() => {
    if (latest?.role === "user" && run.data?.status === "succeeded") {
      void client.invalidateQueries({ queryKey: ["messages", conversationId] }, { cancelRefetch: false });
    }
  }, [client, conversationId, latest?.role, run.data?.status]);

  if (!conversation && !agents.length) {
    return (
      <Panel>
        <EmptyState
          title="Create your first agent"
          description="Choose a model, instructions and permissions before starting a conversation."
          actions={<Link to="/agents">Set up an agent</Link>}
        />
      </Panel>
    );
  }

  return (
    <Panel className={styles.pane}>
      <div className={ui.row}>
        {conversation ? (
          <div className={styles.agent}>
            <Subtitle1 as="h2" title={conversation.title} className={styles.title}>
              {conversation.title}
            </Subtitle1>
            <Caption1 className={ui.muted}>{agent?.name ?? "Unavailable agent"}</Caption1>
          </div>
        ) : (
          <Select
            className={styles.agent}
            aria-label="Agent"
            value={agent?.id ?? ""}
            disabled={send.isPending}
            onChange={(_, data) => {
              setSelected(data.value);
              setSelection(undefined);
            }}
          >
            {!agent && <option value="">Choose an agent</option>}
            {agents.map((item) => (
              <option key={item.id} value={item.id} disabled={!item.enabled}>
                {item.name}
                {!item.enabled && " · Disabled"}
              </option>
            ))}
          </Select>
        )}
        <ModelOptions
          agent={agent}
          value={overrides}
          inherited={inherited}
          disabled={!agent?.enabled || send.isPending}
          onApply={setSelection}
        />
        {azureDefault && model?.providerId === azureDefault.providerId && <AzureCreditIndicator compact />}
        <SearchOptions search={search} disabled={!agent?.enabled || send.isPending} />
        {conversation && (
          <Button
            className={styles.end}
            appearance="subtle"
            icon={<DeleteRegular />}
            aria-label="Delete conversation"
            title="Delete conversation"
            disabled={blocked || send.isPending}
            onClick={() => onDelete(conversation)}
          />
        )}
      </div>
      {search.value !== "off" && (
        <Caption1 className={ui.muted}>
          This agent may send queries to {searchLabels[search.value]}. Search only for public information.
          {search.value === "azure" && " Use a tool-enabled Responses deployment on the granted connection."}
        </Caption1>
      )}
      {!agent?.enabled && (
        <MessageBar intent="warning">
          <MessageBarBody>
            {conversation ? "This agent is unavailable." : "Choose an enabled agent to start chatting."}{" "}
            <Link to="/agents">Manage agents</Link>
          </MessageBarBody>
        </MessageBar>
      )}
      <section
        ref={feed}
        className={styles.feed}
        aria-label="Messages"
        onScroll={({ currentTarget }) => {
          follow.current =
            currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop < 48;
        }}
      >
        {!conversation ? (
          <div className={styles.welcome}>
            <BotSparkleRegular className={styles.bot} aria-hidden />
            <Subtitle1 as="h2">{agent?.name ?? "New conversation"}</Subtitle1>
            <div className={ui.muted}>
              {agent?.description || "Ask a question or give your agent a task."}
            </div>
            {agent && (
              <Caption1 className={ui.muted}>
                Memory {agent.memory ? "on" : "off"} · {agent.maxTokens.toLocaleString()} token budget ·{" "}
                <Link to={`/agents?id=${agent.id}`}>Agent settings</Link>
              </Caption1>
            )}
          </div>
        ) : (
          <div className={styles.messages} ref={transcript}>
            {messages.query.isPending && <Loading label="Loading messages…" />}
            <Older query={messages.query} label="Older messages" />
            {messages.items.toReversed().map((message) => (
              <MessageCard
                key={message.id}
                message={message}
                agent={agent}
                earlier={message.executionId !== executionId}
              />
            ))}
            {messages.query.data && !latest && <EmptyState title="No messages yet" />}
            {executionId && (
              <QueryState query={run}>
                {(current) => <Activity key={executionId} run={current} answered={answered} />}
              </QueryState>
            )}
          </div>
        )}
      </section>
      <Composer
        sending={send.isPending}
        blocked={blocked || !agent?.enabled}
        error={send.error}
        previous={messages.items.find((message) => message.role === "user")?.content}
        answered={answered}
        onSend={(prompt, clear) => {
          if (!agent?.enabled || blocked || send.isPending) return;
          send.mutate(
            {
              agentId: agent.id,
              prompt,
              conversationId,
              webSearch: search.value,
              model: selection ? (selection.model ?? null) : undefined,
              reasoning: selection ? (selection.reasoning ?? null) : undefined,
            },
            {
              onSuccess: (turn) => {
                clear?.();
                setSelection(undefined);
                follow.current = true;
                if (feed.current) feed.current.scrollTop = feed.current.scrollHeight;
                onStarted({ ...turn, search: search.current });
              },
              onError: () => {
                // Reconcile a stale conversation or an uncertain submission without repeating the write.
                void client.invalidateQueries({ queryKey: ["conversations"] });
                if (conversationId) void client.invalidateQueries({ queryKey: ["messages", conversationId] });
              },
            },
          );
        }}
      />
    </Panel>
  );
}
