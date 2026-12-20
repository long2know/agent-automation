import { Button, Caption1, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { ChatAddRegular, HistoryRegular } from "@fluentui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import type { ChatResponse, Conversation, Message } from "../../shared/index.js";
import { allPages, api } from "../api";
import { useAction, useResource } from "../hooks";
import { useMedia } from "../media";
import {
  ConfirmDialog,
  EditorDrawer,
  EmptyState,
  Loading,
  Page,
  Panel,
  QueryState,
  Time,
  useUiStyles,
} from "../ui";
import { ChatPane } from "./chat/ChatPane";
import { Older, useHistory } from "./chat/history";

const useStyles = makeStyles({
  layout: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: tokens.spacingHorizontalL,
    height: "max(32rem, calc(100dvh - 10.5rem))",
    minWidth: 0,
    gridTemplateRows: "minmax(0, 1fr)",
  },
  split: { gridTemplateColumns: "minmax(14rem, 22%) minmax(0, 1fr)" },
  history: { minHeight: 0, paddingInline: tokens.spacingHorizontalM },
  list: {
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalXS,
    overflowY: "auto",
    padding: tokens.spacingHorizontalXS,
  },
  entry: {
    display: "grid",
    gap: tokens.spacingVerticalXXS,
    padding: tokens.spacingHorizontalS,
    borderRadius: tokens.borderRadiusMedium,
    color: tokens.colorNeutralForeground1,
    textDecorationLine: "none",
    ":hover": { backgroundColor: tokens.colorNeutralBackground1Hover },
    '&[aria-current="page"]': {
      backgroundColor: tokens.colorBrandBackground2,
      color: tokens.colorBrandForeground2,
      fontWeight: tokens.fontWeightSemibold,
    },
  },
  title: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  announcement: {
    position: "absolute",
    width: "1px",
    height: "1px",
    whiteSpace: "nowrap",
    overflow: "hidden",
    clipPath: "inset(50%)",
  },
});

export default function Chat() {
  const styles = useStyles();
  const ui = useUiStyles();
  const navigate = useNavigate();
  const location = useLocation();
  const { id } = useParams();
  const [params] = useSearchParams();
  const client = useQueryClient();
  const compact = useMedia("(max-width: 68rem)");
  const [drawer, setDrawer] = useState(false);
  const [sidebar, setSidebar] = useState(true);
  const [started, setStarted] = useState<ChatResponse>();
  const [reply, setReply] = useState<Message>();
  const announce = useCallback((message?: Message) => {
    setStarted(undefined);
    setReply(message);
  }, []);
  const [deleting, setDeleting] = useState<Conversation>();
  const remove = useAction(api.conversations.remove, ["conversations", "executions"], "Conversation deleted");
  const agents = useResource(["agents", "chat"], (signal) => allPages(api.agents.list, signal));
  const { items, query } = useHistory(["conversations", "chat"], api.conversations.list, 100);
  const conversation = items.find((item) => item.id === id);
  const { hasNextPage, isFetching, error, fetchNextPage } = query;
  const locating = !!id && !conversation && !error && (hasNextPage || isFetching);

  // Search and bookmarked links can point beyond the first page of conversations.
  useEffect(() => {
    if (locating && hasNextPage && !isFetching) void fetchNextPage();
  }, [locating, hasNextPage, isFetching, fetchNextPage]);

  const history = (
    <nav className={styles.list} aria-label="Conversation history">
      {query.isPending && <Loading label="Loading conversations…" />}
      {query.data && !items.length && <Caption1 className={ui.muted}>Your chats will appear here.</Caption1>}
      {items.map((item) => (
        <Link
          key={item.id}
          to={`/chat/${item.id}`}
          className={styles.entry}
          aria-current={item.id === id ? "page" : undefined}
          onClick={() => setDrawer(false)}
        >
          <span className={styles.title} title={item.title}>
            {item.title}
          </span>
          <Caption1 className={ui.muted}>
            <Time value={item.updatedAt} />
          </Caption1>
        </Link>
      ))}
      <Older query={query} label="Older conversations" />
    </nav>
  );

  return (
    <Page
      title="Chat"
      actions={
        <>
          <Button
            icon={<HistoryRegular />}
            aria-label="Conversation history"
            aria-expanded={compact ? drawer : sidebar}
            onClick={() => (compact ? setDrawer(!drawer) : setSidebar(!sidebar))}
          >
            {!compact && "History"}
          </Button>
          <Button appearance="primary" icon={<ChatAddRegular />} onClick={() => navigate("/chat")}>
            New chat
          </Button>
        </>
      }
    >
      <div className={styles.announcement} aria-live="polite" aria-atomic="true">
        {reply && reply.conversationId === id && <span key={reply.id}>Assistant: {reply.content}</span>}
      </div>
      <div className={mergeClasses(styles.layout, !compact && sidebar && styles.split)}>
        {compact ? (
          <EditorDrawer title="Conversations" open={drawer} onClose={() => setDrawer(false)}>
            {history}
          </EditorDrawer>
        ) : (
          sidebar && (
            <Panel title="Conversations" className={styles.history}>
              {history}
            </Panel>
          )
        )}
        {locating ? (
          <Loading label="Opening conversation…" />
        ) : id && !conversation ? (
          error ? (
            <Older query={query} label="Retry" />
          ) : (
            <EmptyState
              title="Conversation unavailable"
              description="It may have been deleted or you may no longer have access."
              actions={<Button onClick={() => query.refetch()}>Refresh history</Button>}
            />
          )
        ) : (
          <QueryState query={agents}>
            {(all) => (
              <ChatPane
                key={id ?? location.key}
                agents={all}
                conversation={conversation}
                requestedAgent={params.get("agentId")}
                initial={started?.conversationId === id ? started : undefined}
                announce={announce}
                onStarted={(turn) => {
                  if (turn.conversationId !== id) {
                    setStarted(turn);
                    navigate(`/chat/${turn.conversationId}`);
                  }
                }}
                onDelete={(item) => {
                  remove.reset();
                  setDeleting(item);
                }}
              />
            )}
          </QueryState>
        )}
      </div>
      {deleting && (
        <ConfirmDialog
          open
          title="Delete conversation?"
          message={`This removes “${deleting.title}” and its messages. Execution history and saved memories are kept.`}
          busy={remove.isPending}
          error={remove.error}
          confirmLabel="Delete"
          onCancel={() => setDeleting(undefined)}
          onConfirm={() =>
            remove.mutate(deleting.id, {
              onSuccess: () => {
                client.removeQueries({ queryKey: ["messages", deleting.id] });
                setDeleting(undefined);
                if (id === deleting.id) navigate("/chat", { replace: true });
              },
            })
          }
        />
      )}
    </Page>
  );
}
