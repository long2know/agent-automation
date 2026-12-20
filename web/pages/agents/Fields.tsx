import {
  Body1Strong,
  Caption1,
  Checkbox,
  makeStyles,
  SearchBox,
  Textarea,
  tokens,
} from "@fluentui/react-components";
import { type ReactNode, useState } from "react";
import type { UseFormRegisterReturn } from "react-hook-form";
import type { Page } from "../../../shared/index.js";
import { allPages, type PageParams } from "../../api";
import { useResource } from "../../hooks";
import { FormField, useUiStyles } from "../../ui";

const useStyles = makeStyles({
  group: {
    border: 0,
    padding: 0,
    margin: 0,
    minWidth: 0,
    overflowWrap: "anywhere",
  },
  choices: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalXS,
    maxHeight: "14rem",
    overflowY: "auto",
    marginBlockStart: tokens.spacingVerticalS,
    padding: tokens.spacingHorizontalXXS,
  },
  invalid: { color: tokens.colorPaletteRedForeground1 },
  json: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200 },
});

export function useChoices<T>(
  area: "agents" | "skills" | "automations" | "connections",
  list: (params: PageParams, signal: AbortSignal) => Promise<Page<T>>,
  enabled = true,
) {
  return useResource([area, "assignment-options"], (signal) => allPages(list, signal), { enabled });
}

type Choice = { id: string; name: string; disabled?: boolean; detail?: string };
type ChoiceProps = {
  label: string;
  hint: ReactNode;
  empty: ReactNode;
  choices: Choice[];
  selected: string[];
  limit: number;
  onChange: (selected: string[]) => void;
  error?: string;
};

export function Choices({ label, hint, empty, choices, selected, limit, onChange, error }: ChoiceProps) {
  const ui = useUiStyles();
  const styles = useStyles();
  const [search, setSearch] = useState("");
  const missing: Choice[] = selected
    .filter((id) => !choices.some((option) => option.id === id))
    .map((id) => ({ id, name: id, detail: "Not in the current catalog" }));
  const options = [...missing, ...choices];
  const needle = search.trim().toLocaleLowerCase();
  const filtered = options.filter((option) => option.name.toLocaleLowerCase().includes(needle));
  return (
    <fieldset className={styles.group}>
      <legend>
        <Body1Strong>{label}</Body1Strong> · {selected.length}/{limit}
      </legend>
      <Caption1 className={ui.muted}>{hint}</Caption1>
      {error && (
        <div className={styles.invalid} role="alert">
          {error}
        </div>
      )}
      <div className={styles.choices}>
        {(options.length > 8 || search) && (
          <SearchBox
            aria-label={`Filter ${label}`}
            placeholder="Filter by name"
            value={search}
            onChange={(_, data) => setSearch(data.value)}
          />
        )}
        {!options.length
          ? empty
          : !filtered.length
            ? "No matches"
            : filtered.map((option) => {
                const checked = selected.includes(option.id);
                return (
                  <Checkbox
                    key={option.id}
                    label={
                      <span>
                        {option.name}
                        {option.detail && <Caption1 className={ui.muted}> · {option.detail}</Caption1>}
                      </span>
                    }
                    checked={checked}
                    disabled={!checked && (option.disabled || selected.length >= limit)}
                    onChange={() =>
                      onChange(checked ? selected.filter((id) => id !== option.id) : [...selected, option.id])
                    }
                  />
                );
              })}
      </div>
    </fieldset>
  );
}

export function JsonField({
  label,
  hint,
  registration,
  error,
  placeholder = "{}",
}: {
  label: string;
  hint: string;
  registration: UseFormRegisterReturn;
  error?: string;
  placeholder?: string;
}) {
  const styles = useStyles();
  return (
    <FormField label={label} hint={hint} error={error}>
      <Textarea
        rows={3}
        resize="vertical"
        spellCheck={false}
        className={styles.json}
        {...registration}
        placeholder={placeholder}
      />
    </FormField>
  );
}

export function OutputSchema(props: { registration: UseFormRegisterReturn; error?: string }) {
  return (
    <JsonField
      {...props}
      label="Output schema (JSON)"
      hint="Optional. Agent and selected skill schemas must match. Use a JSON Schema object without references or regular expressions."
      placeholder={'{"type":"object","properties":{"summary":{"type":"string"}},"required":["summary"]}'}
    />
  );
}
