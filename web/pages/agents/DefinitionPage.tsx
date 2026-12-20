import {
  Body1Strong,
  Button,
  Caption1,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  MessageBar,
  MessageBarBody,
} from "@fluentui/react-components";
import {
  AddRegular,
  ArrowDownloadRegular,
  ArrowSyncRegular,
  ChevronLeftRegular,
  ChevronRightRegular,
  CopyRegular,
  DeleteRegular,
  EditRegular,
  HistoryRegular,
  MoreHorizontalRegular,
  PauseRegular,
  PlayRegular,
} from "@fluentui/react-icons";
import { type UseQueryResult, useQueryClient } from "@tanstack/react-query";
import { type ComponentType, type ReactNode, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { Agent, AgentInput, Page as Results, Skill, SkillInput } from "../../../shared/index.js";
import { ApiFailure, type PageParams } from "../../api";
import { useAction, usePage, useResource, useSession } from "../../hooks";
import {
  ConfirmDialog,
  EditorDrawer,
  EmptyState,
  ErrorState,
  Grid,
  type GridColumn,
  Loading,
  Page,
  QueryState,
  StatusBadge,
  Time,
  useUiStyles,
} from "../../ui";
import { jsonText } from "./definitions";

type Definition = Agent | Skill;
type Configuration = AgentInput | SkillInput;
type Client<T, Input> = {
  list: (params: PageParams, signal: AbortSignal) => Promise<Results<T>>;
  get: (id: string, signal?: AbortSignal) => Promise<T>;
  versions: (id: string, params: PageParams, signal: AbortSignal) => Promise<Results<T>>;
  create: (input: Input) => Promise<T>;
  update: (id: string, input: Input, version: number) => Promise<T>;
  remove: (id: string) => Promise<void>;
};

export type EditorProps<Input> = {
  id?: string;
  initial?: Input;
  onSave: (input: Input) => void;
  onCancel: () => void;
  busy: boolean;
  error: unknown;
};

type PageProps<T, Input> = {
  area: "agents" | "skills";
  description: ReactNode;
  client: Client<T, Input>;
  config: (row: T) => Input;
  editor: ComponentType<EditorProps<Input>>;
  columns: GridColumn<T>[];
  icon?: (row: T) => ReactNode;
  onExport: (input: Input) => void;
  importAction?: (review: (input: Input) => void) => ReactNode;
};

type Change<T> = { row: T; action: "Enable" | "Disable" | "Delete" };

function versionConflict(error: unknown) {
  return error instanceof ApiFailure && error.status === 412;
}

function consequence(row: Definition, action: Change<Definition>["action"]) {
  if (action === "Delete") {
    return "skillIds" in row
      ? "This also deletes its versions, conversations and agent-specific memories. This can’t be undone."
      : "This deletes all versions. Unassign it from agents first. This can’t be undone.";
  }
  if (action === "Disable") {
    return "skillIds" in row
      ? "Chats and automations won’t be able to use this agent."
      : "Agents assigned this skill won’t run until you remove or re-enable it.";
  }
  if ("fallback" in row && row.fallback) {
    return `This restores its permissions and authorizes sending run data to its configured fallback, ${row.fallback.model}.`;
  }
  return "This makes the saved configuration available for runs again.";
}

function VersionHistory<T extends Definition, Input extends Configuration>({
  page,
  row,
  onClose,
  duplicate,
}: {
  page: PageProps<T, Input>;
  row: T;
  onClose: () => void;
  duplicate: (row: T) => void;
}) {
  const ui = useUiStyles();
  const [offset, setOffset] = useState(0);
  const versions = useResource([page.area, "versions", row.id, offset], (signal) =>
    page.client.versions(row.id, { limit: 1, offset }, signal),
  );
  return (
    <EditorDrawer open title="Version history" onClose={onClose}>
      <QueryState query={versions}>
        {({ items: [version], total }) =>
          version ? (
            <div className={ui.stack}>
              <Body1Strong>
                {version.name} · Version {version.version} of {total}
              </Body1Strong>
              <div className={ui.row}>
                <StatusBadge status={version.enabled ? "enabled" : "disabled"} />
                <Time value={version.createdAt} />
              </div>
              <div className={ui.row}>
                <Button
                  icon={<ChevronLeftRegular />}
                  disabled={offset + 1 >= total}
                  onClick={() => setOffset(offset + 1)}
                >
                  Older
                </Button>
                <Button
                  icon={<ChevronRightRegular />}
                  iconPosition="after"
                  disabled={!offset}
                  onClick={() => setOffset(offset - 1)}
                >
                  Newer
                </Button>
                <Button icon={<CopyRegular />} onClick={() => duplicate(version)}>
                  Duplicate
                </Button>
                <Button icon={<ArrowDownloadRegular />} onClick={() => page.onExport(page.config(version))}>
                  Export
                </Button>
              </div>
              <pre className={ui.code}>{jsonText(page.config(version))}</pre>
            </div>
          ) : (
            <EmptyState title="No saved versions" />
          )
        }
      </QueryState>
    </EditorDrawer>
  );
}

function DefinitionEditor<T extends Definition, Input extends Configuration>({
  page,
  title,
  initial,
  detail,
  onClose,
}: {
  page: PageProps<T, Input>;
  title: string;
  initial?: Input;
  detail?: UseQueryResult<T>;
  onClose: () => void;
}) {
  const ui = useUiStyles();
  const { user } = useSession();
  const { area, client, config, editor: Editor } = page;
  // The row includes both the initial fields and their If-Match version. A refetch only updates the preview.
  const [base, setBase] = useState(detail?.data);
  const [replacement, setReplacement] = useState<T>();
  const save = useAction(
    (input: Input) => (base ? client.update(base.id, input, base.version) : client.create(input)),
    [area, "search"],
    area === "agents" ? "Agent saved" : "Skill saved",
  );
  const newer = base && detail?.data && detail.data.version > base.version ? detail.data : undefined;
  const refresh = () => detail?.refetch();
  return (
    <EditorDrawer open title={title} busy={save.isPending} onClose={onClose}>
      <div className={ui.stack}>
        {base && detail && (
          <div className={ui.row}>
            <StatusBadge status={`Version ${base.version}`} />
            <Caption1>Owner: {base.ownerId === user.id ? user.name : base.ownerId}</Caption1>
            <Caption1>
              Updated <Time value={base.updatedAt} />
            </Caption1>
            <Button
              type="button"
              size="small"
              icon={<ArrowSyncRegular />}
              disabled={detail.isFetching || save.isPending}
              onClick={refresh}
            >
              Refresh saved version
            </Button>
          </div>
        )}
        {detail?.error && <ErrorState error={detail.error} onRetry={refresh} />}
        {base && !save.isPending && (newer || versionConflict(save.error)) && (
          <>
            <MessageBar intent="warning">
              <MessageBarBody>
                Your draft is still based on version {base.version}.{" "}
                {newer
                  ? `Version ${newer.version} is now saved. Compare it before reloading.`
                  : "Refresh the saved version to review changes."}{" "}
                Refreshing keeps your unsaved edits.
              </MessageBarBody>
            </MessageBar>
            {newer && (
              <>
                <details>
                  <summary>Review saved version {newer.version}</summary>
                  <pre className={ui.code}>{jsonText(config(newer))}</pre>
                </details>
                <div className={ui.row}>
                  <Button type="button" disabled={detail?.isFetching} onClick={() => setReplacement(newer)}>
                    Load version {newer.version}
                  </Button>
                </div>
              </>
            )}
          </>
        )}
        <Editor
          key={base?.version}
          id={base?.id}
          initial={base ? config(base) : initial}
          busy={save.isPending}
          error={save.error}
          onSave={(input) =>
            save.mutate(input, {
              onSuccess: onClose,
              onError: (error) => {
                if (versionConflict(error)) void refresh();
              },
            })
          }
          onCancel={onClose}
        />
      </div>
      {replacement && (
        <ConfirmDialog
          open
          title="Discard unsaved changes?"
          message={`Loading version ${replacement.version} replaces your draft. Copy any edits you want to keep first.`}
          confirmLabel="Discard and reload"
          onConfirm={() => {
            setBase(replacement);
            setReplacement(undefined);
            save.reset();
          }}
          onCancel={() => setReplacement(undefined)}
        />
      )}
    </EditorDrawer>
  );
}

export function DefinitionPage<T extends Definition, Input extends Configuration>(
  props: PageProps<T, Input>,
) {
  const { area, description, client, config, icon, importAction, onExport } = props;
  const title = area === "agents" ? "Agents" : "Skills";
  const noun = area === "agents" ? "agent" : "skill";
  const ui = useUiStyles();
  const cache = useQueryClient();
  const [params, setParams] = useSearchParams();
  const id = params.get("id") ?? "";
  const [draft, setDraft] = useState<{ title: string; initial?: Input }>();
  const [history, setHistory] = useState<T>();
  const [change, setChange] = useState<Change<T>>();
  const page = usePage([area], client.list);
  const detail = useResource([area, "detail", id], (signal) => client.get(id, signal), { enabled: !!id });
  const update = useAction(
    async ({ row, action }: Change<T>) => {
      if (action === "Delete") return client.remove(row.id);
      await client.update(row.id, { ...config(row), enabled: action === "Enable" }, row.version);
    },
    [area, "search", "memory", "conversations"],
    `${title} updated`,
  );
  const staleChange = change?.action !== "Delete" && versionConflict(update.error);

  function close() {
    setDraft(undefined);
    if (id) setParams({}, { replace: true });
  }

  function duplicate(row: T) {
    setHistory(undefined);
    setDraft({
      title: `Duplicate ${noun}`,
      initial: { ...config(row), name: `${row.name.slice(0, 113)} (copy)`, enabled: false },
    });
  }

  function confirm(row: T, action: Change<T>["action"]) {
    update.reset();
    setChange({ row, action });
  }

  function actions(row: T) {
    return (
      <Menu>
        <MenuTrigger disableButtonEnhancement>
          <Button
            appearance="subtle"
            icon={<MoreHorizontalRegular />}
            aria-label={`Actions for ${row.name}`}
          />
        </MenuTrigger>
        <MenuPopover>
          <MenuList>
            <MenuItem icon={<EditRegular />} onClick={() => setParams({ id: row.id })}>
              Edit
            </MenuItem>
            <MenuItem icon={<CopyRegular />} onClick={() => duplicate(row)}>
              Duplicate
            </MenuItem>
            <MenuItem icon={<HistoryRegular />} onClick={() => setHistory(row)}>
              Version history
            </MenuItem>
            <MenuItem icon={<ArrowDownloadRegular />} onClick={() => onExport(config(row))}>
              Export
            </MenuItem>
            <MenuDivider />
            <MenuItem
              icon={row.enabled ? <PauseRegular /> : <PlayRegular />}
              onClick={() => confirm(row, row.enabled ? "Disable" : "Enable")}
            >
              {row.enabled ? "Disable" : "Enable"}
            </MenuItem>
            <MenuItem icon={<DeleteRegular />} onClick={() => confirm(row, "Delete")}>
              Delete
            </MenuItem>
          </MenuList>
        </MenuPopover>
      </Menu>
    );
  }

  return (
    <Page
      title={title}
      description={description}
      actions={
        <>
          {importAction?.((initial) => setDraft({ title: `Import ${noun}`, initial }))}
          <Button
            appearance="primary"
            icon={<AddRegular />}
            onClick={() => setDraft({ title: `New ${noun}` })}
          >
            New {noun}
          </Button>
        </>
      }
    >
      <Grid<T>
        label={title}
        page={page}
        empty={`No ${area} yet. Create your first ${noun} to get started.`}
        actions={
          <Button
            type="button"
            icon={<ArrowSyncRegular />}
            disabled={page.query.isFetching}
            onClick={() => page.query.refetch()}
          >
            Refresh
          </Button>
        }
        columns={[
          {
            key: "name",
            label: "Name",
            value: (row) => row.name,
            interactive: true,
            render: (row) => (
              <div className={ui.row}>
                {icon?.(row)}
                <Link to={`?id=${row.id}`}>{row.name}</Link>
              </div>
            ),
          },
          { key: "description", label: "Description", value: (row) => row.description, hidden: true },
          {
            key: "status",
            label: "Status",
            value: (row) => row.enabled,
            render: (row) => <StatusBadge status={row.enabled ? "enabled" : "disabled"} />,
          },
          ...props.columns,
          {
            key: "version",
            label: "Version",
            value: (row) => row.version,
            interactive: true,
            render: (row) => (
              <Button
                appearance="subtle"
                size="small"
                icon={<HistoryRegular />}
                aria-label={`Version history for ${row.name}`}
                onClick={() => setHistory(row)}
              >
                v{row.version}
              </Button>
            ),
          },
          {
            key: "updated",
            label: "Updated",
            value: (row) => row.updatedAt,
            render: (row) => <Time value={row.updatedAt} />,
          },
          { key: "actions", label: "Actions", render: actions, interactive: true },
        ]}
      />
      {id && !detail.data ? (
        <EditorDrawer open title={`Edit ${noun}`} onClose={close}>
          {detail.error ? <ErrorState error={detail.error} onRetry={() => detail.refetch()} /> : <Loading />}
        </EditorDrawer>
      ) : (
        (id || draft) && (
          <DefinitionEditor
            key={id}
            page={props}
            title={id ? `Edit ${noun}` : (draft?.title ?? title)}
            initial={draft?.initial}
            detail={id ? detail : undefined}
            onClose={close}
          />
        )
      )}
      {history && (
        <VersionHistory
          page={props}
          row={history}
          duplicate={duplicate}
          onClose={() => setHistory(undefined)}
        />
      )}
      {change && (
        <ConfirmDialog
          open
          title={staleChange ? "Version conflict" : `${change.action} ${noun}?`}
          message={
            staleChange ? (
              `This ${noun} changed. Refresh the list and review it before trying again.`
            ) : (
              <>
                <strong>{change.row.name}</strong> — {consequence(change.row, change.action)}
              </>
            )
          }
          confirmLabel={staleChange ? "Refresh list" : change.action}
          busy={update.isPending}
          error={update.error}
          onCancel={() => setChange(undefined)}
          onConfirm={() => {
            if (staleChange) {
              setChange(undefined);
              void cache.invalidateQueries({ queryKey: [area] });
            } else {
              update.mutate(change, { onSuccess: () => setChange(undefined) });
            }
          }}
        />
      )}
    </Page>
  );
}
