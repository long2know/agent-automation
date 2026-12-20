import {
  Button,
  Caption1,
  createTableColumn,
  DataGrid,
  DataGridBody,
  DataGridCell,
  DataGridHeader,
  DataGridHeaderCell,
  type DataGridProps,
  DataGridRow,
  Menu,
  MenuItemCheckbox,
  MenuList,
  MenuPopover,
  MenuTrigger,
  makeStyles,
  SearchBox,
  Select,
  tokens,
} from "@fluentui/react-components";
import { ChevronLeftRegular, ChevronRightRegular, TableSettingsRegular } from "@fluentui/react-icons";
import { type ReactNode, useEffect, useState } from "react";
import type { usePage } from "./hooks";
import { EmptyState, ErrorState, Loading, Panel, useUiStyles } from "./surfaces";

const useStyles = makeStyles({
  bar: {
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "space-between",
    gap: tokens.spacingHorizontalS,
    alignItems: "center",
  },
  search: { flex: "1 1 12rem", minWidth: 0, maxWidth: "26rem" },
  scroll: { overflowX: "auto", minWidth: 0 },
  head: { backgroundColor: tokens.colorNeutralBackground2, fontWeight: tokens.fontWeightSemibold },
  cell: { overflowWrap: "anywhere", paddingBlock: tokens.spacingVerticalS },
});

type Value = string | number | boolean | null | undefined;

export type GridColumn<T> = {
  key: string;
  label: string;
  value?: (item: T) => Value;
  render?: (item: T) => ReactNode;
  hidden?: boolean;
  interactive?: boolean;
};

type GridProps<T> = {
  label: string;
  columns: readonly GridColumn<T>[];
  rowId?: (item: T) => string | number;
  empty?: string;
  actions?: ReactNode;
} & ({ page: ReturnType<typeof usePage<T>>; items?: never } | { items: readonly T[]; page?: never });

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const unsorted: NonNullable<DataGridProps["sortState"]> = {
  sortColumn: undefined,
  sortDirection: "ascending",
};

function compare(a: Value, b: Value) {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return collator.compare(String(a ?? ""), String(b ?? ""));
}

function display(value: Value) {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return value ?? "—";
}

export function Grid<T>({ label, columns, page, items, rowId, empty, actions }: GridProps<T>) {
  const ui = useUiStyles();
  const styles = useStyles();
  const [local, setLocal] = useState({ q: "", offset: 0, limit: 25 });
  const { params, setParams } = page ?? { params: local, setParams: setLocal };
  const { q, offset, limit } = params;
  const [draft, setDraft] = useState<string>();
  const [sort, setSort] = useState(unsorted);
  const [hidden, setHidden] = useState(() => columns.filter((column) => column.hidden).map((c) => c.key));

  useEffect(() => {
    if (draft === undefined) return;
    const handle = window.setTimeout(() => {
      setParams((previous) => ({ ...previous, q: draft, offset: 0 }));
      setDraft(undefined);
    }, 250);
    return () => window.clearTimeout(handle);
  }, [draft, setParams]);

  const visible = columns.filter((c) => !hidden.includes(c.key));
  if (!visible.length && columns.length) visible.push(columns[0]);
  const definitions = visible.map(({ key, label, value, render }) =>
    createTableColumn<T>({
      columnId: key,
      renderHeaderCell: () => label,
      renderCell: (item) => (render ? render(item) : display(value?.(item))),
      compare: value ? (a, b) => compare(value(a), value(b)) : undefined,
    }),
  );

  // Local arrays must be filtered and sorted before slicing. For server pages DataGrid
  // applies the same comparator to just the rows the server returned.
  const needle = q.trim().toLocaleLowerCase();
  const filtered = items?.filter(
    (item) =>
      !needle ||
      columns.some(
        (c) =>
          c.value &&
          String(display(c.value(item)))
            .toLocaleLowerCase()
            .includes(needle),
      ),
  );
  const total = page?.query.data?.total ?? filtered?.length ?? 0;
  const start = Math.min(offset, Math.floor(Math.max(0, total - 1) / limit) * limit);
  const selected = definitions.find((c) => c.columnId === sort.sortColumn);
  if (selected && filtered && filtered.length > limit) {
    const order = sort.sortDirection === "ascending" ? 1 : -1;
    filtered.sort((a, b) => order * selected.compare(a, b));
  }
  const rows = page?.query.data?.items ?? filtered?.slice(start, start + limit) ?? [];

  function identify(row: T) {
    if (rowId) return rowId(row);
    if (
      row &&
      typeof row === "object" &&
      "id" in row &&
      (typeof row.id === "string" || typeof row.id === "number")
    ) {
      return row.id;
    }
    return rows.indexOf(row);
  }

  return (
    <Panel>
      <div className={styles.bar}>
        {(page || columns.some((c) => c.value)) && (
          <SearchBox
            className={styles.search}
            aria-label={`Filter ${label}`}
            placeholder={`Filter ${label.toLocaleLowerCase()}`}
            maxLength={120}
            value={draft ?? q}
            onChange={(_, data) => {
              if (page) setDraft(data.value);
              else setLocal({ ...local, q: data.value, offset: 0 });
            }}
          />
        )}
        <div className={ui.row}>
          {actions}
          {columns.length > 1 && (
            <Menu
              persistOnItemClick
              checkedValues={{ columns: visible.map((c) => c.key) }}
              onCheckedValueChange={(_, { checkedItems }) => {
                if (!checkedItems.length) return;
                setHidden(columns.map((c) => c.key).filter((key) => !checkedItems.includes(key)));
                if (!checkedItems.includes(String(sort.sortColumn))) setSort(unsorted);
              }}
            >
              <MenuTrigger disableButtonEnhancement>
                <Button type="button" icon={<TableSettingsRegular />}>
                  Columns
                </Button>
              </MenuTrigger>
              <MenuPopover>
                <MenuList aria-label={`Visible columns for ${label}`}>
                  {columns.map((c) => (
                    <MenuItemCheckbox
                      key={c.key}
                      name="columns"
                      value={c.key}
                      disabled={visible.length === 1 && visible[0].key === c.key}
                    >
                      {c.label}
                    </MenuItemCheckbox>
                  ))}
                </MenuList>
              </MenuPopover>
            </Menu>
          )}
        </div>
      </div>
      {page?.query.isError ? (
        <ErrorState error={page.query.error} onRetry={() => page.query.refetch()} />
      ) : page?.query.isPending ? (
        <Loading label={`Loading ${label.toLocaleLowerCase()}…`} />
      ) : !rows.length ? (
        <EmptyState
          title={q ? "No matches" : (empty ?? `No ${label.toLocaleLowerCase()} yet.`)}
          description={q ? "Try a different filter." : undefined}
        />
      ) : (
        <>
          <div className={styles.scroll}>
            <DataGrid
              aria-label={label}
              aria-busy={page?.query.isFetching}
              items={rows}
              columns={definitions}
              getRowId={identify}
              style={{ minWidth: `${visible.length * 9}rem` }}
              sortable
              sortState={sort}
              onSortChange={(_, state) => {
                setSort(state);
                if (!page) setLocal((p) => ({ ...p, offset: 0 }));
              }}
            >
              <DataGridHeader>
                <DataGridRow<T> className={styles.head}>
                  {({ renderHeaderCell }) => <DataGridHeaderCell>{renderHeaderCell()}</DataGridHeaderCell>}
                </DataGridRow>
              </DataGridHeader>
              <DataGridBody<T>>
                {({ item, rowId }) => (
                  <DataGridRow<T> key={rowId}>
                    {({ columnId, renderCell }) => (
                      <DataGridCell
                        className={styles.cell}
                        focusMode={visible.find((c) => c.key === columnId)?.interactive ? "group" : "cell"}
                      >
                        {renderCell(item)}
                      </DataGridCell>
                    )}
                  </DataGridRow>
                )}
              </DataGridBody>
            </DataGrid>
          </div>
          <div className={styles.bar}>
            <Caption1 className={ui.muted} aria-live="polite">
              {start + 1}–{start + rows.length} of {total}
              {page && total > limit && selected ? " · Sorted within this page" : ""}
            </Caption1>
            <div className={ui.row}>
              <Select
                aria-label="Rows per page"
                value={String(limit)}
                onChange={(_, data) => setParams({ ...params, limit: Number(data.value), offset: 0 })}
              >
                {[10, 25, 50, 100, 200].map((size) => (
                  <option key={size} value={size}>
                    {size} per page
                  </option>
                ))}
              </Select>
              <Button
                type="button"
                icon={<ChevronLeftRegular />}
                aria-label="Previous page"
                disabled={start === 0}
                onClick={() => setParams({ ...params, offset: Math.max(0, start - limit) })}
              />
              <Button
                type="button"
                icon={<ChevronRightRegular />}
                aria-label="Next page"
                disabled={start + limit >= total}
                onClick={() => setParams({ ...params, offset: start + limit })}
              />
            </div>
          </div>
        </>
      )}
    </Panel>
  );
}
