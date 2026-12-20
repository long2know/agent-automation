import { Toast, ToastTitle, useToastController } from "@fluentui/react-components";
import {
  type QueryClient,
  type QueryKey,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useReducer, useState } from "react";
import type { ExecutionEvent, Page } from "../shared/index.js";
import { api, type PageParams } from "./api";

export { useSession } from "./session";

type Options = { enabled?: boolean; refetchInterval?: number | false };

export function useResource<T>(key: QueryKey, load: (signal: AbortSignal) => Promise<T>, options?: Options) {
  return useQuery({ queryKey: key, queryFn: ({ signal }) => load(signal), ...options });
}

// SSE may end before an earlier detail request resolves. The persisted run is authoritative.
export function useExecutionDetail(id: string) {
  return useQuery({
    queryKey: ["executions", id],
    queryFn: ({ signal }) => api.executions.get(id, signal),
    enabled: !!id,
    refetchInterval: (query) => (query.state.data && !query.state.data.finishedAt ? 3000 : false),
  });
}

export function usePage<T>(
  key: QueryKey,
  load: (params: Required<PageParams>, signal: AbortSignal) => Promise<Page<T>>,
  options?: Options,
) {
  const [params, setParams] = useState({ q: "", offset: 0, limit: 25 });
  const query = useResource([...key, params], (signal) => load(params, signal), options);
  const total = query.data?.total;

  // Removing the last row of a page should return to the last populated page.
  useEffect(() => {
    if (total !== undefined && params.offset > 0 && params.offset >= total) {
      setParams((p) => ({ ...p, offset: Math.floor(Math.max(0, total - 1) / p.limit) * p.limit }));
    }
  }, [params.offset, total]);

  return { query, params, setParams };
}

function invalidateKeys(client: QueryClient, keys: readonly string[]) {
  return Promise.all(keys.map((key) => client.invalidateQueries({ queryKey: [key] })));
}

export function useAction<TResult, TVariables = void>(
  action: (variables: TVariables) => Promise<TResult>,
  invalidate: readonly string[] = [],
  success?: string,
) {
  const client = useQueryClient();
  const { dispatchToast } = useToastController();
  return useMutation({
    mutationFn: (variables: TVariables) => action(variables),
    retry: false,
    gcTime: 0,
    onSuccess: async () => {
      if (success) {
        dispatchToast(
          <Toast>
            <ToastTitle>{success}</ToastTitle>
          </Toast>,
          { intent: "success" },
        );
      }
      await invalidateKeys(client, invalidate);
    },
  });
}

type Stream = {
  id?: string;
  attempt: number;
  events: ExecutionEvent[];
  done: boolean;
  error: Error | null;
};
const initial: Stream = { events: [], done: false, error: null, attempt: 0 };

export function useExecutionStream(id: string | undefined, enabled = true) {
  const client = useQueryClient();
  const [stream, setStream] = useState<Stream>(initial);
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    if (!enabled || !id) return;
    const controller = new AbortController();
    const seen = new Set<string>();
    const events: ExecutionEvent[] = [];
    let failures = 0;
    let timer: number | undefined;
    let frame: number | undefined;
    setStream({ ...initial, id, attempt });

    function publish(done = false, error: Error | null = null) {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      setStream({ id, attempt, events: events.slice(), done, error });
    }

    function connect() {
      if (!id || controller.signal.aborted) return;
      try {
        api.executions.stream(id, {
          signal: controller.signal,
          after: events.at(-1)?.id,
          onEvent(event) {
            if (seen.has(event.id)) return;
            seen.add(event.id);
            events.push(event);
            failures = 0;
            // Coalesce token bursts and history replay into one render per frame.
            frame ??= requestAnimationFrame(() => publish());
          },
          onEnd() {
            publish(true);
            void invalidateKeys(client, [
              "executions",
              "conversations",
              "messages",
              "dashboard",
              "approvals",
            ]);
          },
          onError(error) {
            if (error.code === "stream_interrupted" && failures < 3) {
              timer = window.setTimeout(connect, 1000 * 2 ** failures++);
            } else {
              publish(false, error);
            }
          },
        });
      } catch (error) {
        publish(false, error instanceof Error ? error : new Error("Cannot start live updates."));
      }
    }
    connect();

    return () => {
      controller.abort();
      window.clearTimeout(timer);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [client, id, enabled, attempt]);

  const { events, done, error } = id === stream.id && attempt === stream.attempt ? stream : initial;
  return { events, done, error, retry };
}
