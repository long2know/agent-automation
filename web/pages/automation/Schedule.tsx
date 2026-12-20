import {
  Body1Strong,
  Caption1,
  Checkbox,
  Input,
  MessageBar,
  MessageBarBody,
  Select,
  Spinner,
} from "@fluentui/react-components";
import cronstrue from "cronstrue";
import { useEffect, useId, useState } from "react";
import { type Trigger, triggerSchema } from "../../../shared/index.js";
import { api, basePath } from "../../api";
import { useResource, useSession } from "../../hooks";
import { ErrorState, FormField, useUiStyles } from "../../ui";
import { AutomationField, Choice, DateTimeField, useEditorStyles } from "./Fields";
import { isRecurring, triggerProblem } from "./validation";

const triggers = [
  ["manual", "Manual only"],
  ["cron", "Recurring schedule"],
  ["once", "One time"],
  ["completion", "After another automation succeeds"],
  ["condition", "Monitor a condition"],
  ["heartbeat", "Heartbeat"],
  ["webhook", "Authenticated webhook"],
] as const;
const frequencies = [
  ["minutes", "Every N minutes"],
  ["hourly", "Hourly"],
  ["daily", "Daily"],
  ["weekly", "Weekly"],
  ["weekdays", "Specific weekdays"],
  ["monthly", "Monthly"],
  ["custom", "Custom cron"],
] as const;
type Frequency = (typeof frequencies)[number][0];
const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const zones = ["UTC", ...Intl.supportedValuesOf("timeZone")];

export function describeTrigger(trigger: Trigger) {
  const { type, cron, at, timezone } = trigger;
  if (at && type === "once")
    return `Once · ${new Date(at).toLocaleString(undefined, { timeZone: timezone, dateStyle: "medium", timeStyle: "short" })}`;
  if (cron && isRecurring(type)) {
    const prefix = type === "heartbeat" ? "Heartbeat · " : type === "condition" ? "Monitor · " : "";
    return prefix + cronstrue.toString(cron, { throwExceptionOnParseError: false });
  }
  return triggers.find(([key]) => key === type)?.[1] ?? type;
}

function frequencyFor(cron: string): Frequency {
  const [minute, hour, day, month, weekday] = cron.split(/\s+/);
  if (/^\*\/\d+$/.test(minute) && `${hour} ${day} ${month} ${weekday}` === "* * * *") return "minutes";
  if (!/^\d+$/.test(minute) || month !== "*") return "custom";
  if (hour === "*" && day === "*" && weekday === "*") return "hourly";
  if (!/^\d+$/.test(hour)) return "custom";
  if (weekday === "*" && /^\d+$/.test(day)) return "monthly";
  if (day !== "*") return "custom";
  if (weekday === "*") return "daily";
  if (/^[0-6]$/.test(weekday)) return "weekly";
  return /^([0-6],)+[0-6]$/.test(weekday) ? "weekdays" : "custom";
}

function numbers(first: number, last: number) {
  return Array.from({ length: last - first + 1 }, (_, i) => i + first).map((value) => (
    <option key={value}>{value}</option>
  ));
}

function CronFields({ cron, onChange }: { cron: string; onChange: (cron: string) => void }) {
  const ui = useUiStyles();
  const styles = useEditorStyles();
  const [mode, setMode] = useState(() => frequencyFor(cron));
  const [minute, hour, day, , weekday] = cron.split(/\s+/);
  const timed = ["daily", "weekly", "weekdays", "monthly"].includes(mode);
  const time = `${hour?.padStart(2, "0")}:${minute.padStart(2, "0")}`;
  const currentDays = weekday?.split(",") ?? [];

  function changeFrequency(frequency: Frequency) {
    setMode(frequency);
    const clock = timed ? `${minute} ${hour}` : "0 23";
    switch (frequency) {
      case "minutes":
        onChange("*/15 * * * *");
        break;
      case "hourly":
        onChange("0 * * * *");
        break;
      case "daily":
        onChange(`${clock} * * *`);
        break;
      case "weekly":
        onChange(`${clock} * * 0`);
        break;
      case "weekdays":
        onChange(`${clock} * * 1,2,3,4,5`);
        break;
      case "monthly":
        onChange(`${clock} 1 * *`);
        break;
    }
  }

  return (
    <>
      <div className={styles.fields}>
        <Choice label="Frequency" choices={frequencies} value={mode} onChange={changeFrequency} />
        {mode === "minutes" && (
          <FormField label="Minutes" hint="Restarts at the top of each hour.">
            <Select
              value={Number(minute.slice(2))}
              onChange={(_, data) => onChange(`*/${data.value} * * * *`)}
            >
              {numbers(1, 59)}
            </Select>
          </FormField>
        )}
        {mode === "hourly" && (
          <FormField label="Minute of the hour">
            <Select value={Number(minute)} onChange={(_, data) => onChange(`${data.value} * * * *`)}>
              {numbers(0, 59)}
            </Select>
          </FormField>
        )}
        {timed && (
          <FormField label="Time" required>
            <Input
              type="time"
              value={time}
              onChange={(_, data) => {
                if (!data.value) return;
                const [hours, minutes] = data.value.split(":");
                onChange(`${Number(minutes)} ${Number(hours)} ${day} * ${weekday}`);
              }}
            />
          </FormField>
        )}
        {mode === "weekly" && (
          <FormField label="Day of the week">
            <Select value={weekday} onChange={(_, data) => onChange(`${minute} ${hour} * * ${data.value}`)}>
              {days.map((label, i) => (
                <option key={label} value={i}>
                  {label}
                </option>
              ))}
            </Select>
          </FormField>
        )}
        {mode === "monthly" && (
          <FormField
            label="Day of the month"
            hint={Number(day) > 28 ? "Shorter months may be skipped." : undefined}
          >
            <Select
              value={Number(day)}
              onChange={(_, data) => onChange(`${minute} ${hour} ${data.value} * *`)}
            >
              {numbers(1, 31)}
            </Select>
          </FormField>
        )}
      </div>
      {mode === "weekdays" && (
        <div className={ui.row}>
          {days.map((label, i) => {
            const key = String(i);
            const checked = currentDays.includes(key);
            return (
              <Checkbox
                key={label}
                label={label}
                checked={checked}
                disabled={checked && currentDays.length === 1}
                onChange={() => {
                  const next = checked ? currentDays.filter((d) => d !== key) : [...currentDays, key].sort();
                  onChange(`${minute} ${hour} * * ${next.join(",")}`);
                }}
              />
            );
          })}
        </div>
      )}
      <FormField
        label="Cron expression"
        required
        hint="Minute · Hour · Day of month · Month · Day of week (0 = Sunday)"
      >
        <Input
          value={cron}
          maxLength={120}
          input={{ className: styles.monospace, spellCheck: false }}
          onChange={(_, data) => {
            setMode("custom");
            onChange(data.value);
          }}
        />
      </FormField>
    </>
  );
}

function Preview({ trigger, paused }: { trigger: Trigger; paused: boolean }) {
  const ui = useUiStyles();
  const styles = useEditorStyles();
  const [debounced, setDebounced] = useState(trigger);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(trigger), 300);
    return () => window.clearTimeout(timer);
  }, [trigger]);
  const pending = JSON.stringify(trigger) !== JSON.stringify(debounced);
  const parsed = triggerSchema.safeParse(trigger);
  const problem = triggerProblem(trigger) ?? parsed.error?.issues[0]?.message;
  const preview = useResource(
    ["schedules", "preview", debounced],
    (signal) => api.previewSchedule(debounced, signal),
    { enabled: !pending && !problem },
  );
  if (problem)
    return (
      <MessageBar intent="warning">
        <MessageBarBody>{problem}</MessageBarBody>
      </MessageBar>
    );
  if (pending || preview.isPending) return <Spinner size="tiny" label="Previewing schedule…" />;
  if (preview.isError) return <ErrorState error={preview.error} onRetry={() => preview.refetch()} />;
  const formatter = new Intl.DateTimeFormat(undefined, {
    timeZone: trigger.timezone,
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  return (
    <div className={styles.section} aria-live="polite">
      <Body1Strong>{preview.data.description}</Body1Strong>
      <Caption1 className={ui.muted}>
        {trigger.type === "once" ? "Scheduled time" : "Next five runs"}
        {paused && " · Preview only, currently paused"}
      </Caption1>
      {preview.data.times.map((time) => (
        <time key={time} dateTime={time}>
          {formatter.format(new Date(time))}
        </time>
      ))}
    </div>
  );
}

export function Schedule({
  value,
  onChange,
  jobId,
  paused,
}: {
  value: Trigger;
  onChange: (value: Trigger) => void;
  jobId?: string;
  paused: boolean;
}) {
  const { type, timezone } = value;
  const { user } = useSession();
  const zonesId = useId();
  const ui = useUiStyles();
  const scheduled = isRecurring(type) || type === "once";

  function changeType(next: Trigger["type"]) {
    const nextTrigger: Trigger = {
      type: next,
      missed: value.missed,
      timezone: triggerSchema.shape.timezone.safeParse(timezone).data ?? user.settings.timezone,
    };
    if (isRecurring(next)) nextTrigger.cron = value.cron ?? (next === "cron" ? "0 23 * * *" : "*/30 * * * *");
    onChange(nextTrigger);
  }

  return (
    <div className={ui.stack}>
      <Choice
        label="Trigger"
        value={type}
        onChange={changeType}
        choices={triggers}
        hint="You can also run any saved automation manually."
      />
      {type === "completion" && (
        <AutomationField
          label="Preceding automation"
          value={value.afterId}
          excludeId={jobId}
          onChange={(afterId) => onChange({ ...value, afterId: afterId || undefined })}
        />
      )}
      {type === "webhook" && (
        <>
          <div className={ui.code}>
            POST {basePath}/api/automations/{jobId ?? "{id}"}/webhook
          </div>
          <span>
            Only enabled automations accept calls. Use an authenticated same-origin request with the header{" "}
            <code>X-Agent-Automation: 1</code>. This is not a public URL.
          </span>
        </>
      )}
      {type === "condition" && (
        <span>
          Add a condition or a step guard in Steps. Read the data first, then check it before running an
          agent.
        </span>
      )}
      {type === "heartbeat" && (
        <span>
          Check regularly. Use step guards and an actionable notification policy to stay quiet when nothing
          needs attention.
        </span>
      )}
      {isRecurring(type) && (
        <CronFields cron={value.cron ?? ""} onChange={(cron) => onChange({ ...value, cron })} />
      )}
      {scheduled && (
        <>
          <FormField
            label="Time zone (IANA)"
            required
            hint="Search by region or city, for example America/Los_Angeles."
          >
            <Input
              value={timezone}
              maxLength={100}
              input={{ list: zonesId, autoComplete: "off" }}
              onChange={(_, data) => onChange({ ...value, timezone: data.value })}
            />
          </FormField>
          <datalist id={zonesId}>
            {zones.map((zone) => (
              <option key={zone} value={zone} />
            ))}
          </datalist>
          {type === "once" && (
            <DateTimeField
              label="Run at"
              required
              value={value.at}
              zone={timezone}
              onChange={(at) => onChange({ ...value, at: at || undefined })}
            />
          )}
          <Choice
            label="Missed runs"
            value={value.missed}
            choices={[
              ["once", "Run once when available"],
              ["skip", "Skip missed runs"],
              ["catchup", "Catch up in order"],
            ]}
            onChange={(missed) => onChange({ ...value, missed })}
          />
          <Preview trigger={value} paused={paused} />
        </>
      )}
    </div>
  );
}
