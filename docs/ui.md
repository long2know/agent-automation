# Agent Automation UI

Pages are default exports in `web/pages/*.tsx`. The shell owns FluentProvider, the signed-in
session, a shared TanStack Query client, light/dark/system appearance, toasts, navigation,
breadcrumbs, search (Ctrl/Cmd+K), route loading and error boundaries. Do not add another
shell, HTTP client or cache. The UI follows agent-buddy's compact icon rail, header and model
controls, nomnomcam's responsive cards and persisted appearance, and the Fluent surfaces
used by mahjong-copilot-cli. Use Fluent v9, `makeStyles` and `tokens`, not hardcoded colors.

## Routes

`/` → `Dashboard`, `/chat` and `/chat/:id` → `Chat`, `/agents` → `Agents`,
`/automations` and `/workflows` → `Automations`, `/history` and `/history/:id` → `History`,
`/approvals` → `Approvals`, `/connections` → `Connections`, `/connectors` → `Connectors`,
`/providers` and `/models` → `Providers`, `/skills` → `Skills`, `/memory` → `Memory`,
`/fitness` → `Fitness`, `/notifications` → `Notifications`, `/settings` → `Settings`,
`/admin` → `Admin` (admin only). `/dashboard` redirects to `/`. Use React Router `Link`,
`useNavigate`, `useParams` and `useLocation`. Search links to `/chat/:id`, `/history/:id`
or `/<area>?id=<id>`; honor that ID for agents, skills, connections and automations.
Never rely on frontend navigation for authorization.

## Imports from a page

```tsx
import { Button } from "@fluentui/react-components";
import type { Agent } from "../../shared/index.js";
import { api } from "../api";
import { usePage, useSession } from "../hooks";
import { Grid, type GridColumn, Page, StatusBadge, Time } from "../ui";

export default function Agents() {
  const { user } = useSession();
  const agents = usePage(["agents"], api.agents.list);
  const refresh = () => agents.query.refetch();
  const columns: GridColumn<Agent>[] = [
    { key: "name", label: "Name", value: row => row.name },
    { key: "status", label: "Status", value: row => row.enabled,
      render: row => <StatusBadge status={row.enabled ? "enabled" : "disabled"} /> },
    { key: "updated", label: "Updated", value: row => row.updatedAt,
      render: row => <Time value={row.updatedAt} /> },
  ];
  return (
    <Page title="Agents" description={`Available to ${user.name}`}
      actions={<Button onClick={refresh}>Refresh</Button>}>
      <Grid label="Agents" columns={columns} page={agents} empty="No agents yet." />
    </Page>
  );
}
```

### `../ui`

- `Page` takes `title: string`, optional `description`, `actions`, `className` and children.
  Use one per page. `Panel` is a card with the same props, `title` optional. `useUiStyles()`
  returns Griffel classes `stack`, `row`, `columns`, `actions`, `muted`, `code`, `fullWidth`.
  Use `columns` for auto-fitting form/card layouts, `row` for wrapping controls.
- `Grid<T>` takes `label`, `columns: readonly GridColumn<T>[]` and either `page` from
  `usePage` **or** `items: readonly T[]` for in-memory lists. Optional `rowId: (item) =>
  string | number` (defaults to `item.id`), `empty: string`, `actions: ReactNode`.
  Columns take `key`, `label`, optional `value(row)` (string/number/boolean/null/undefined
  used for sorting, local search and default rendering), `render(row)` (ReactNode, e.g.
  a Fluent Menu for row actions), `hidden` (initially hidden) and `interactive` (keyboard
  focus enters cell controls). Give each column a value or a renderer. Server pages use
  debounced `q`, `offset` and `limit`; sorting applies to the loaded page. Local lists are
  filtered and sorted before pagination. Both have a column chooser and page sizes.
- `QueryState` takes `query` (TanStack query result) and a render child, e.g.
  `<QueryState query={q}>{data => <Panel>{data.name}</Panel>}</QueryState>`.
  `Loading` takes optional `label`; `EmptyState` takes `title` and optional `description`,
  `actions`; `ErrorState` takes `error: unknown` and optional `onRetry`. Use `ErrorState`
  for mutation failures; do not automatically repeat writes.
- `StatusBadge` takes `status: string` and optional `label: string`. `Time` takes
  `value: string | null | undefined` and optional `dateOnly: boolean`, displays user time.
- `Form` takes `onSubmit`, children and optional `submitLabel` (default Save), `busy`,
  `error`, `onCancel`, `className`. `FormField` takes `label`, a Fluent control child
  and optional `required`, `hint`, `error` (validation message).
- `EditorDrawer` and `FormDialog` take `open`, `title`, `onClose`, children and optional
  `busy`. Put a `Form` inside. `ConfirmDialog` takes `open`, `title`, `message`,
  `onConfirm`, `onCancel` and optional `confirmLabel`, `busy`, `error`.
- `ModelPicker` takes `value?: ModelRef`, `onChange(value: ModelRef | undefined)`, optional
  `reasoning`, `onReasoningChange(value: Reasoning | undefined)`, `required`, `disabled`,
  `system` (restrict to system connections managed by this user for platform settings).
  It discovers models for the selected connection. An empty selection means inherit;
  never silently choose another provider.

```tsx
import { Input } from "@fluentui/react-components";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { memorySchema, type MemoryInput } from "../../shared/index.js";
import { api } from "../api";
import { useAction } from "../hooks";
import { Form, FormField } from "../ui";

function AddMemory() {
  const form = useForm({ resolver: zodResolver(memorySchema) });
  const save = useAction((data: MemoryInput) => api.memory.create(data), ["memory"], "Memory saved");
  return (
    <Form onSubmit={form.handleSubmit(data => save.mutate(data))}
      busy={save.isPending} error={save.error}>
      <FormField label="Memory" required error={form.formState.errors.text?.message}>
        <Input {...form.register("text")} />
      </FormField>
    </Form>
  );
}
```

### `../hooks`

- `useSession(): Session` is always defined in pages. Update `user.settings` with
  `api.updateSettings` and invalidate `["session"]`; the theme follows the saved preference.
- `useResource(key, load, options?)` calls `load(signal)` and returns a TanStack query result.
  `usePage(key, load, options?)` calls `load(params: PageParams, signal)` and returns
  `{query, params, setParams}`. Both take a TanStack query key array and optional
  `{enabled?: boolean, refetchInterval?: number | false}`. Include all external filters
  and IDs in the key. Example:
  `usePage(["executions", status], (p, s) => api.executions.list({...p, status}, s), {refetchInterval: 5000})`.
- `useAction(action, invalidate?, success?)` wraps `useMutation` (no automatic retry).
  Use a single-argument function, e.g. `useAction((id: string) => api.executions.cancel(id),
  ["executions", "dashboard"], "Cancellation requested")`. `invalidate` is an array of
  **first** key strings, `success` an optional toast. Use `mutate(value, {onSuccess})`.
- `useExecutionDetail(id)` polls nonterminal runs until PostgreSQL confirms a final
  state. Use alongside `useExecutionStream` so event completion cannot leave a stale detail.
- `useExecutionStream(id: string | undefined, enabled = true)` returns
  `{events: ExecutionEvent[], done, error, retry}`. Replays from the start, resumes after the
  last event on interruption, closes on terminal `end`, ID change or unmount. Use
  `events.filter(e => e.type === "delta").map(e => e.message).join("")` for live chat.
  Completion invalidates `executions`, `conversations`, `messages`, `dashboard` and `approvals`.

### `../api`

`api` is the only HTTP client. Methods return promises of the models in
[`architecture.md`](architecture.md) and accept a final optional `AbortSignal`.
`ApiFailure` extends `Error` with `status`, `code`, optional `requestId`.
`PageParams` = `{q?: string, offset?: number, limit?: number}`. `p` below is optional.
Use `allPages(api.agents.list, signal)` from `../api` for complete option lists only;
use `usePage` for paginated grids.
Prefer the resource namespace as the first query key string.

| Namespace | Methods (after `api.`) |
| --- | --- |
| Session | `session()`, `updateSettings(settings)`, `dashboard()`, `search(q)` |
| `admin` | `users(p)` → `Page<ManagedUser>`, `setEnabled(id, enabled)` → `ManagedUser`, `settings()`, `saveSettings(platform)`, `audit(p)` |
| `agents`, `skills`, `memory`, `automations`, `connections` | `list(p)`, `get(id)`, `create(input)`, `remove(id)`; `connections.list` also accepts `kind`; `automations.list` accepts `scope: "workflows"` |
| `memory`, `automations`, `connections` | `update(id, input)` |
| `agents`, `skills` | `versions(id, p)`; `update(id, input, version)` requires the original version |
| `connections` | `test(id)`, `disconnect(id)`, `models(id)`, `device(id)`, `poll(id)`, `tools(id)`, `authorize(id)` |
| Discovery & runs | `connectors()`, `tools()`, `runTool({name, input, connectionId?, dryRun?})`, `previewSchedule(trigger)`, `automations.run(id, dryRun = false)`, `automations.webhook(id)`, `automations.pause(id)` |
| Chat | `chat({agentId, prompt, conversationId?, model?, reasoning?})`, `conversations.list(p)`, `conversations.messages(id, p)`, `conversations.remove(id)` |
| `executions` | `list(p)` also accepts `status`, `automationId`, `conversationId`; `get(id)`, `cancel(id)`, `events(id, after?)`, `stream(id, {onEvent, onEnd, onError, after?, signal?})` (returns a cleanup function, normally use the hook) |
| `approvals` | `list(p)` also accepts `status`, `executionId`; `decide(id, approve)` |
| `notifications` | `list(p)`, `read(id)` |
| `fitness` | `upload(sourceId, activity, file)`, `migrate(sourceId, destinationId, dryRun, file)`, `records(p)`, `reconcile(id, activityId)` |

Use labeled buttons (including icon-only actions), dismissible Fluent overlays, validation
near fields and a clear recovery path. Never put credentials in keys, URLs, storage or
toasts. Prefer the shared responsive layouts to fixed widths and let the grid own overflow.
Run the browser client contract tests with `node --import tsx --test web/api.test.ts`.
