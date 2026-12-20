import { Button } from "@fluentui/react-components";
import { type QueryKey, type UseInfiniteQueryResult, useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { Page } from "../../../shared/index.js";
import type { PageParams } from "../../api";
import { ErrorState } from "../../ui";

export function useHistory<T extends { id: string }>(
  key: QueryKey,
  load: (params: PageParams, signal: AbortSignal) => Promise<Page<T>>,
  limit: number,
  enabled = true,
) {
  const query = useInfiniteQuery({
    queryKey: key,
    enabled,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => load({ offset: pageParam, limit }, signal),
    getNextPageParam: ({ items, total }, _, offset) => {
      const next = offset + items.length;
      return items.length && next < total ? next : undefined;
    },
  });
  const items = useMemo(() => {
    // An incoming turn can shift offsets between requests for older pages.
    const rows = new Map<string, T>();
    for (const page of query.data?.pages ?? []) {
      for (const item of page.items) if (!rows.has(item.id)) rows.set(item.id, item);
    }
    return [...rows.values()];
  }, [query.data]);
  return { items, query };
}

export function Older({ query, label }: { query: UseInfiniteQueryResult; label: string }) {
  if (query.error) {
    return (
      <ErrorState
        error={query.error}
        onRetry={() => (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())}
      />
    );
  }
  if (!query.hasNextPage) return null;
  return (
    <Button appearance="subtle" disabled={query.isFetching} onClick={() => query.fetchNextPage()}>
      {query.isFetchingNextPage ? "Loading…" : label}
    </Button>
  );
}
