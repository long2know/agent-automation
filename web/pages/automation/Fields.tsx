import {
  Button,
  Caption1,
  type FieldProps,
  Input,
  makeStyles,
  Select,
  Textarea,
  tokens,
} from "@fluentui/react-components";
import { DateTime } from "luxon";
import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { Connection, ConnectionKind } from "../../../shared/index.js";
import { allPages, api } from "../../api";
import { useResource } from "../../hooks";
import { ErrorState, FormField, useUiStyles } from "../../ui";

export const useEditorStyles = makeStyles({
  fields: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 12rem), 1fr))",
    gap: tokens.spacingHorizontalM,
    minWidth: 0,
  },
  compact: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalS, minWidth: 0 },
  section: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
    padding: tokens.spacingHorizontalM,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
    overflowWrap: "anywhere",
    minWidth: 0,
  },
  between: { justifyContent: "space-between" },
  monospace: { fontFamily: tokens.fontFamilyMonospace },
  variable: { maxWidth: "100%", overflowWrap: "anywhere" },
});

export function Choice<T extends string>({
  label,
  choices,
  value,
  onChange,
  hint,
  error,
}: {
  label: string;
  choices: readonly (readonly [T, string])[];
  value: T;
  onChange: (value: T) => void;
  hint?: FieldProps["hint"];
  error?: string;
}) {
  return (
    <FormField label={label} hint={hint} error={error}>
      <Select
        value={value}
        onChange={(_, data) => {
          const option = choices.find(([key]) => key === data.value);
          if (option) onChange(option[0]);
        }}
      >
        {choices.map(([key, text]) => (
          <option key={key} value={key}>
            {text}
          </option>
        ))}
      </Select>
    </FormField>
  );
}

export function useConnections(enabled = true) {
  return useResource(
    ["connections", "automation-options"],
    (signal) => allPages(api.connections.list, signal),
    { enabled },
  );
}

export function useAgents(enabled = true) {
  return useResource(["agents", "automation-options"], (signal) => allPages(api.agents.list, signal), {
    enabled,
  });
}

type PickerProps = {
  label: string;
  value?: string;
  onChange: (value: string) => void;
  error?: string;
};

export function ConnectionField({
  label,
  kind,
  value,
  onChange,
  error,
  optional,
  allow,
}: PickerProps & { kind?: ConnectionKind; optional?: string; allow?: (connection: Connection) => boolean }) {
  const connections = useConnections();
  const options = connections.data?.filter(
    (c) => c.status !== "disconnecting" && (!kind || c.kind === kind) && (!allow || allow(c)),
  );
  const selected = options?.find((c) => c.id === value);
  return (
    <div>
      <FormField
        label={label}
        required={!optional}
        error={error ?? (options && value && !selected ? "Choose an available connection." : undefined)}
        hint={
          options?.length === 0 ? (
            <Link to="/connections" target="_blank" rel="noreferrer">
              Add a connection
            </Link>
          ) : undefined
        }
      >
        <Select
          value={value ?? ""}
          disabled={connections.isPending}
          onChange={(_, data) => onChange(data.value)}
        >
          <option value="">{connections.isPending ? "Loading…" : (optional ?? "Select a connection")}</option>
          {value && !selected && (
            <option disabled value={value}>
              Unavailable connection
            </option>
          )}
          {options?.map((c) => (
            <option key={c.id} value={c.id} disabled={c.status === "disconnected"}>
              {c.name}
              {!kind && ` · ${c.kind}`}
              {c.status !== "connected" && ` · ${c.status}`}
            </option>
          ))}
        </Select>
      </FormField>
      {connections.error && <ErrorState error={connections.error} onRetry={() => connections.refetch()} />}
    </div>
  );
}

export function AutomationField({
  label,
  value,
  onChange,
  excludeId,
  error,
}: PickerProps & { excludeId?: string }) {
  const jobs = useResource(["automations", "targets"], (signal) => allPages(api.automations.list, signal));
  const options = jobs.data?.filter((job) => job.id !== excludeId);
  return (
    <>
      <FormField
        label={label}
        required
        error={error}
        hint={options?.length === 0 ? "Create another automation first." : undefined}
      >
        <Select disabled={jobs.isPending} value={value ?? ""} onChange={(_, data) => onChange(data.value)}>
          <option value="">{jobs.isPending ? "Loading…" : "Choose an automation"}</option>
          {value && !options?.some((job) => job.id === value) && (
            <option value={value} disabled>
              Unavailable automation
            </option>
          )}
          {options?.map((job) => (
            <option key={job.id} value={job.id}>
              {job.name}
              {!job.enabled && " · Paused"}
            </option>
          ))}
        </Select>
      </FormField>
      {jobs.error && <ErrorState error={jobs.error} onRetry={() => jobs.refetch()} />}
    </>
  );
}

const localFormat = "yyyy-MM-dd'T'HH:mm";

export function DateTimeField({
  label,
  value,
  onChange,
  zone,
  required,
}: PickerProps & { zone: string; required?: boolean }) {
  const date = value && DateTime.fromISO(value, { zone });
  const gap = date && value?.length === 16 && date.toFormat(localFormat) !== value;
  const offsets = date && !gap ? date.getPossibleOffsets() : [];
  return (
    <div>
      <FormField
        label={label}
        hint={zone}
        required={required}
        error={gap ? "That time does not exist in this time zone." : undefined}
      >
        <Input
          type="datetime-local"
          value={date && !gap ? date.toFormat(localFormat) : (value ?? "")}
          onChange={(_, { value: local }) => {
            const instant = DateTime.fromISO(local, { zone });
            // Keep skipped DST wall times invalid rather than silently shifting the requested hour.
            onChange(instant.toFormat(localFormat) === local ? (instant.toUTC().toISO() ?? "") : local);
          }}
        />
      </FormField>
      {offsets.length > 1 && date && (
        <FormField label="Repeated hour">
          <Select
            value={date.offset}
            onChange={(_, data) => {
              const selected = offsets.find((choice) => String(choice.offset) === data.value);
              if (selected) onChange(selected.toUTC().toISO() ?? "");
            }}
          >
            {offsets.map((choice) => (
              <option key={choice.offset} value={choice.offset}>
                UTC{choice.toFormat("ZZ")}
              </option>
            ))}
          </Select>
        </FormField>
      )}
    </div>
  );
}

type TemplateProps = PickerProps & {
  variables: string[];
  hint?: FieldProps["hint"];
  placeholder?: string;
  maxLength?: number;
  rows?: number;
  json?: boolean;
  optional?: boolean;
};

export function TemplateField({
  label,
  value = "",
  onChange,
  variables,
  error,
  hint,
  placeholder,
  maxLength,
  rows = 4,
  json,
  optional,
}: TemplateProps) {
  const ui = useUiStyles();
  const styles = useEditorStyles();
  const ref = useRef<HTMLTextAreaElement>(null);
  const [cursor, setCursor] = useState<number>();
  const [highlight, setHighlight] = useState(0);
  const partial = cursor === undefined ? undefined : /\{\{([^{}]*)$/.exec(value.slice(0, cursor))?.[1];
  const options = [...new Set(variables)];
  const matches =
    partial === undefined
      ? []
      : options.filter((path) => path.toLowerCase().includes(partial.trim().toLowerCase())).slice(0, 6);
  const selected = highlight < matches.length ? highlight : 0;

  function insert(path: string) {
    const field = ref.current;
    if (!field) return;
    const start = field.selectionStart;
    const editing = /\{\{[^{}]*$/.exec(value.slice(0, start));
    const from = editing?.index ?? start;
    const to = field.selectionEnd + (editing && value.startsWith("}}", field.selectionEnd) ? 2 : 0);
    const token = `{{${path}}}`;
    onChange(value.slice(0, from) + token + value.slice(to));
    setCursor(undefined);
    requestAnimationFrame(() => {
      field.focus();
      field.setSelectionRange(from + token.length, from + token.length);
    });
  }

  return (
    <div className={styles.compact}>
      <FormField label={label} required={!optional} error={error} hint={hint}>
        <Textarea
          ref={ref}
          value={value}
          placeholder={placeholder}
          rows={rows}
          resize="vertical"
          maxLength={maxLength}
          textarea={json ? { className: styles.monospace, spellCheck: false } : undefined}
          onChange={(event, data) => {
            setCursor(event.currentTarget.selectionStart);
            setHighlight(0);
            onChange(data.value);
          }}
          onKeyDown={(event) => {
            if (!matches.length || event.nativeEvent.isComposing) return;
            if (event.key === "Enter") insert(matches[selected]);
            else if (event.key === "ArrowDown") setHighlight((selected + 1) % matches.length);
            else if (event.key === "ArrowUp") setHighlight((selected - 1 + matches.length) % matches.length);
            else if (event.key === "Escape") setCursor(undefined);
            else return;
            event.preventDefault();
            event.stopPropagation();
          }}
        />
      </FormField>
      {matches.length > 0 && (
        <div className={ui.row} aria-live="polite">
          {matches.map((path, index) => (
            <Button
              key={path}
              className={styles.variable}
              type="button"
              size="small"
              appearance={index === selected ? "primary" : "secondary"}
              onClick={() => insert(path)}
            >
              {`{{${path}}}`}
            </Button>
          ))}
        </div>
      )}
      {options.length > 0 && (
        <div className={ui.row}>
          <Select
            size="small"
            className={ui.fullWidth}
            aria-label={`Insert variable into ${label}`}
            value=""
            onChange={(_, data) => {
              if (data.value) insert(data.value);
            }}
          >
            <option value="">Insert variable</option>
            {options.map((path) => (
              <option key={path} value={path}>{`{{${path}}}`}</option>
            ))}
          </Select>
          <Caption1 className={ui.muted}>Type {"{{"} for suggestions. Use ↑ ↓ and Enter.</Caption1>
        </div>
      )}
    </div>
  );
}
