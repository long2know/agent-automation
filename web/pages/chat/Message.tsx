import {
  Avatar,
  Body1Strong,
  Button,
  Caption1,
  makeStyles,
  mergeClasses,
  Select,
  Textarea,
  tokens,
} from "@fluentui/react-components";
import { BotRegular, BrainCircuitRegular } from "@fluentui/react-icons";
import { zodResolver } from "@hookform/resolvers/zod";
import { memo, useState } from "react";
import { useForm } from "react-hook-form";
import { Link } from "react-router-dom";
import { type Agent, type MemoryInput, type Message, memorySchema } from "../../../shared/index.js";
import { api } from "../../api";
import { useAction, useSession } from "../../hooks";
import { Form, FormDialog, FormField, Time, useUiStyles } from "../../ui";
import { EarlierActivity } from "./Activity";
import { CopyButton, Markdown } from "./Markdown";

const useStyles = makeStyles({
  message: {
    minWidth: 0,
    width: "fit-content",
    maxWidth: "100%",
    padding: tokens.spacingHorizontalM,
    borderRadius: tokens.borderRadiusXLarge,
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalS,
    overflowWrap: "anywhere",
  },
  sent: {
    alignSelf: "flex-end",
    maxWidth: "min(100%, 46rem)",
    backgroundColor: tokens.colorBrandBackground2,
  },
  prompt: { whiteSpace: "pre-wrap" },
  details: { cursor: "pointer" },
});

function Remember({ agent, text, close }: { agent: Agent; text: string; close: () => void }) {
  const save = useAction((input: MemoryInput) => api.memory.create(input), ["memory"], "Memory saved");
  const form = useForm({
    resolver: zodResolver(memorySchema),
    defaultValues: { text, agentId: agent.id },
  });
  return (
    <FormDialog open title="Save to memory" busy={save.isPending} onClose={close}>
      <Form
        onSubmit={form.handleSubmit((input) => save.mutate(input, { onSuccess: close }))}
        busy={save.isPending}
        error={save.error}
        onCancel={close}
        submitLabel="Save memory"
      >
        <FormField
          label="Memory"
          required
          hint="Review before saving. Never include passwords, access tokens or other credentials."
          error={form.formState.errors.text?.message}
        >
          <Textarea rows={6} resize="vertical" {...form.register("text")} />
        </FormField>
        <FormField
          label="Available to"
          hint={
            agent.memory
              ? "Only agents with memory enabled can use saved facts."
              : `${agent.name} has memory turned off.`
          }
          error={form.formState.errors.agentId?.message}
        >
          <Select {...form.register("agentId", { setValueAs: (value: string) => value || undefined })}>
            <option value={agent.id}>{agent.name} only</option>
            <option value="">All my agents with memory enabled</option>
          </Select>
        </FormField>
        <Link to="/memory">Manage saved memories</Link>
      </Form>
    </FormDialog>
  );
}

type Props = { message: Message; agent?: Agent; earlier: boolean };

export const MessageCard = memo(function MessageCard({ message, agent, earlier }: Props) {
  const styles = useStyles();
  const ui = useUiStyles();
  const { user } = useSession();
  const [remember, setRemember] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const sent = message.role === "user";
  const author = sent ? "You" : (agent?.name ?? "Assistant");
  return (
    <article aria-label={author} className={mergeClasses(styles.message, sent && styles.sent)}>
      <header className={ui.row}>
        {sent ? (
          <Avatar name={user.name} size={24} />
        ) : (
          <Avatar icon={<BotRegular />} color="brand" size={24} />
        )}
        <Body1Strong>{author}</Body1Strong>
        <Caption1 className={ui.muted}>
          <Time value={message.createdAt} />
        </Caption1>
      </header>
      {sent ? <div className={styles.prompt}>{message.content}</div> : <Markdown content={message.content} />}
      <footer className={ui.row}>
        <CopyButton text={() => message.content} />
        {agent && (
          <Button
            size="small"
            appearance="subtle"
            icon={<BrainCircuitRegular />}
            onClick={() => setRemember(true)}
          >
            Save to memory
          </Button>
        )}
        {sent && message.executionId && (
          <Caption1>
            <Link to={`/history/${message.executionId}`}>View execution</Link>
          </Caption1>
        )}
      </footer>
      {earlier && sent && message.executionId && (
        <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
          <summary className={styles.details}>Usage and tool activity</summary>
          {expanded && <EarlierActivity id={message.executionId} />}
        </details>
      )}
      {remember && agent && (
        <Remember agent={agent} text={message.content} close={() => setRemember(false)} />
      )}
    </article>
  );
});
