import assert from "node:assert/strict";
import test from "node:test";
import { ApiFailure, api } from "./api";

test("fitness writes include the origin guard and stream fields before the file", async (t) => {
  const requests: Request[] = [];
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    requests.push(new Request(new URL(path, "https://automation.test"), init));
    return Response.json({});
  });
  const file = new File(["synthetic"], "sample.fit");
  const activity = {
    stravaId: "42",
    title: "Walk",
    type: "Walk",
    start: "2026-03-01T12:00:00Z",
    trainer: false,
    description: "",
  };
  await api.fitness.upload("source", activity, file);
  await api.fitness.migrate("source", "target", true, file);
  for (const request of requests) {
    assert.equal(request.headers.get("X-Agent-Automation"), "1");
    assert.match(request.headers.get("Content-Type") ?? "", /^multipart\/form-data; boundary=/);
  }
  const [upload, migration] = await Promise.all(requests.map((request) => request.formData()));
  assert.deepEqual([...upload.keys()], ["sourceId", "activity", "file"]);
  assert.equal(upload.get("activity"), JSON.stringify(activity));
  assert.deepEqual([...migration.keys()], ["sourceId", "destinationId", "dryRun", "file"]);
  assert.equal(migration.get("dryRun"), "true");
});

test("request failures preserve correlation IDs and distinguish caller cancellation", async (t) => {
  t.mock.method(globalThis, "fetch", async (_path: string, init: RequestInit) => {
    init.signal?.throwIfAborted();
    return Response.json(
      { error: { code: "forbidden", message: "Access denied", requestId: "r-1" } },
      { status: 403 },
    );
  });
  await assert.rejects(
    api.admin.users(),
    (error) => error instanceof ApiFailure && error.status === 403 && error.requestId === "r-1",
  );
  await assert.rejects(api.dashboard(AbortSignal.abort()), { name: "AbortError" });
});

test("a website connection test can finish after the normal request deadline", async (t) => {
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) =>
    milliseconds <= 30_000
      ? AbortSignal.abort(new DOMException("Normal request deadline elapsed", "TimeoutError"))
      : new AbortController().signal,
  );
  t.mock.method(globalThis, "fetch", async (_path: string, init: RequestInit) => {
    init.signal?.throwIfAborted();
    return Response.json({ id: "connection" });
  });

  await assert.rejects(api.connections.test("connection"), ApiFailure);
  assert.equal((await api.connections.test("connection", undefined, 220)).id, "connection");
});

test("live events resume by cursor, reject unrelated runs and close on end or abort", (t) => {
  class TestSource extends EventTarget {
    static current: TestSource;
    closed = false;
    onmessage?: (event: MessageEvent<string>) => void;
    constructor(readonly url: string) {
      super();
      TestSource.current = this;
    }
    close() {
      this.closed = true;
    }
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
  Object.defineProperty(globalThis, "EventSource", { value: TestSource, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "EventSource", previous);
    else Reflect.deleteProperty(globalThis, "EventSource");
  });
  const options = { after: "23", onEvent: t.mock.fn(), onEnd: t.mock.fn(), onError: t.mock.fn() };
  const event = {
    id: "24",
    executionId: "run",
    type: "delta",
    message: "Hello",
    createdAt: "2026-03-01T12:00:00Z",
  };
  api.executions.stream("run", options);
  assert.equal(TestSource.current.url, "/api/executions/run/stream?after=23");
  TestSource.current.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) }));
  TestSource.current.dispatchEvent(new Event("end"));
  assert.equal(TestSource.current.closed, true);
  assert.equal(options.onEnd.mock.callCount(), 1);
  assert.deepEqual(options.onEvent.mock.calls[0].arguments, [event]);

  api.executions.stream("other", options);
  TestSource.current.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) }));
  assert.equal(options.onEvent.mock.callCount(), 1);
  assert.equal(options.onError.mock.callCount(), 1);
  assert.equal(TestSource.current.closed, true);

  const controller = new AbortController();
  api.executions.stream("run", { ...options, signal: controller.signal });
  controller.abort();
  assert.equal(TestSource.current.closed, true);
  assert.equal(options.onError.mock.callCount(), 1);
});
