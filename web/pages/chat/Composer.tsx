import { Button, Caption1, makeStyles, Spinner, Textarea, tokens } from "@fluentui/react-components";
import { ArrowClockwiseRegular, ChevronDownRegular, SendRegular } from "@fluentui/react-icons";
import { useLayoutEffect, useRef, useState } from "react";
import { type Agent, type ModelRef, promptFields, type Reasoning } from "../../../shared/index.js";
import { useSession } from "../../hooks";
import { ErrorState, Form, FormDialog, ModelPicker, useUiStyles } from "../../ui";

const useStyles = makeStyles({
  model: { maxWidth: "100%", minWidth: 0 },
  label: { whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" },
  form: { display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: tokens.spacingVerticalS },
  prompt: { maxHeight: "min(24dvh, 12rem)", overflowY: "auto" },
  hint: { marginInlineEnd: "auto", color: tokens.colorNeutralForeground2 },
});

export type Overrides = { model?: ModelRef; reasoning?: Reasoning };

type ModelProps = {
  agent?: Agent;
  value: Overrides;
  inherited?: ModelRef;
  disabled: boolean;
  onApply: (selection: Overrides) => void;
};

export function ModelOptions({ agent, value, inherited, disabled, onApply }: ModelProps) {
  const styles = useStyles();
  const { azureDefault } = useSession();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Overrides>();
  const current = draft ?? value;
  const model = value.model ?? inherited;
  const reasoning = value.reasoning ?? (value.model ? undefined : agent?.reasoning);
  const fallback = azureDefault ? `Default · ${azureDefault.model} fallback` : "Default model";
  const label = [model?.model ?? fallback, reasoning].filter(Boolean).join(" · ");
  return (
    <>
      <Button
        className={styles.model}
        appearance="subtle"
        icon={<ChevronDownRegular />}
        iconPosition="after"
        aria-label={`Model options: ${label}`}
        disabled={disabled}
        onClick={() => {
          setDraft(undefined);
          setOpen(true);
        }}
      >
        <span className={styles.label}>{label}</span>
      </Button>
      {open && (
        <FormDialog open title="Model options" onClose={() => setOpen(false)}>
          <Form
            onSubmit={() => {
              if (draft) onApply(draft);
              setOpen(false);
            }}
            onCancel={() => setOpen(false)}
            submitLabel="Apply"
          >
            Override the model for this chat, or use the configured defaults.
            <ModelPicker
              value={current.model}
              inherited={inherited}
              reasoning={current.reasoning}
              onChange={(model) => setDraft({ model })}
              onReasoningChange={(reasoning) => setDraft((old) => ({ ...(old ?? value), reasoning }))}
            />
          </Form>
        </FormDialog>
      )}
    </>
  );
}

type ComposerProps = {
  sending: boolean;
  blocked: boolean;
  previous?: string;
  answered: boolean;
  error: unknown;
  onSend: (prompt: string, onSuccess?: () => void) => void;
};

export function Composer({ sending, blocked, previous, answered, error, onSend }: ComposerProps) {
  const styles = useStyles();
  const ui = useUiStyles();
  const [draft, setDraft] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const prompt = promptFields.prompt.safeParse(draft);
  const ready = !sending && !blocked;

  useLayoutEffect(() => {
    const editor = input.current;
    if (!editor) return;
    editor.style.height = "auto";
    if (draft) editor.style.height = `${editor.scrollHeight}px`;
  }, [draft]);

  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && prompt.success) onSend(prompt.data, () => setDraft(""));
      }}
    >
      {ready && answered && !draft && (
        <div className={ui.row}>
          <Caption1 className={ui.muted}>Follow up</Caption1>
          {["Summarize this", "What should I do next?"].map((text) => (
            <Button
              key={text}
              type="button"
              size="small"
              shape="circular"
              onClick={() => {
                setDraft(text);
                input.current?.focus();
              }}
            >
              {text}
            </Button>
          ))}
        </div>
      )}
      {error != null && <ErrorState error={error} />}
      <Textarea
        aria-label="Prompt"
        placeholder={previous ? "Ask a follow-up question…" : "Message your agent…"}
        textarea={{ className: styles.prompt }}
        rows={2}
        maxLength={promptFields.prompt.maxLength ?? undefined}
        value={draft}
        ref={input}
        readOnly={sending}
        onChange={(_, data) => setDraft(data.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (!event.repeat) event.currentTarget.form?.requestSubmit();
        }}
      />
      <div className={ui.actions}>
        <Caption1 className={styles.hint}>Enter to send · Shift+Enter for a new line</Caption1>
        {previous && (
          <Button
            type="button"
            appearance="subtle"
            icon={<ArrowClockwiseRegular />}
            title="Send the last prompt again as a new turn. Authorized tools may run again."
            disabled={!ready}
            onClick={() => onSend(previous)}
          >
            Regenerate
          </Button>
        )}
        <Button
          type="submit"
          appearance="primary"
          icon={sending ? <Spinner size="tiny" /> : <SendRegular />}
          disabled={!ready || !prompt.success}
        >
          Send
        </Button>
      </div>
    </form>
  );
}
