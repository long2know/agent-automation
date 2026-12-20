import {
  Button,
  Caption1,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  MenuItem,
  MenuList,
  makeStyles,
  SearchBox,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useEffect, useId, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "./api";
import { useResource } from "./hooks";
import type { Destination } from "./routes";
import { ErrorState, useUiStyles } from "./surfaces";

const useStyles = makeStyles({
  results: { maxHeight: "45dvh", overflowY: "auto", marginTop: tokens.spacingVerticalS },
  result: { whiteSpace: "normal", overflowWrap: "anywhere" },
});

type Props = { routes: Destination[]; close: () => void };

export function CommandPalette({ routes, close }: Props) {
  const navigate = useNavigate();
  const ui = useUiStyles();
  const styles = useStyles();
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const term = text.trim();
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(term), 200);
    return () => window.clearTimeout(timer);
  }, [term]);
  const hits = useResource(["search", query], (signal) => api.search(query, signal), { enabled: !!query });
  const loading = term !== query || (!!query && hits.isPending);
  const pages = routes
    .filter((route) => route.label.toLocaleLowerCase().includes(term.toLocaleLowerCase()))
    .map((route) => ({ ...route, context: "Go to" }));
  const records = loading
    ? []
    : (hits.data?.flatMap((hit) => {
        const route = routes.find((target) => target.path === `/${hit.area}`);
        if (!route) return [];
        const id = encodeURIComponent(hit.id);
        const path = `${route.path}${route.detail ? `/${id}` : `?id=${id}`}`;
        return [{ ...route, label: hit.label, path, context: route.label }];
      }) ?? []);
  const results = [...pages, ...records];
  function choose(path: string) {
    close();
    navigate(path);
  }
  return (
    <Dialog
      open
      onOpenChange={(_, data) => {
        if (!data.open) close();
      }}
    >
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Search and commands</DialogTitle>
          <DialogContent>
            <SearchBox
              className={ui.fullWidth}
              aria-label="Search pages and records"
              aria-controls={menuId}
              placeholder="Find a page, agent, conversation or run"
              maxLength={120}
              value={text}
              onChange={(_, data) => setText(data.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || results.length === 0) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  choose(results[0].path);
                } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  const entries = menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
                  entries?.[event.key === "ArrowDown" ? 0 : entries.length - 1]?.focus();
                }
              }}
            />
            <MenuList id={menuId} aria-label="Search results" ref={menu} className={styles.results}>
              {results.map(({ icon: Icon, path, label, context }) => (
                <MenuItem
                  key={path}
                  className={styles.result}
                  onClick={() => choose(path)}
                  icon={<Icon />}
                  secondaryContent={<Caption1>{context}</Caption1>}
                >
                  {label}
                </MenuItem>
              ))}
            </MenuList>
            {loading && <Spinner label="Searching…" size="tiny" />}
            {!loading && hits.error && <ErrorState error={hits.error} onRetry={() => hits.refetch()} />}
            {!loading && !hits.error && !results.length && (
              <p role="status">No matches. Try a different term.</p>
            )}
          </DialogContent>
          <DialogActions>
            <Button onClick={close}>Close</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
