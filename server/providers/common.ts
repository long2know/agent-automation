import { createHash } from "node:crypto";
import type { ModelInfo, Usage } from "../../shared/index.js";
import type { ModelRequest } from "../core.js";
import { AppError, authorization, invalid, ModelFailure, unsupported } from "../errors.js";

// Connector names can contain dots and exceed the function-name limit. Keep aliases stable across turns.
export function wireName(name: string): string {
  if (/^[\w-]{1,64}$/.test(name)) return name;
  const suffix = createHash("sha256").update(name).digest("hex").slice(0, 16);
  return `${name.replace(/[^\w-]/g, "_").slice(0, 47)}_${suffix}`;
}

export function selectModel(models: ModelInfo[], request: ModelRequest): ModelInfo {
  const model = models.find(({ id }) => id === request.model);
  if (!model) throw unsupported("The selected model is not available on this connection");
  if (request.reasoning && !model.reasoning.includes(request.reasoning))
    throw unsupported("The selected model does not offer this reasoning effort");
  if (request.tools.length && !model.tools) throw unsupported("The selected model does not support tools");
  if (request.outputSchema && !model.structured)
    throw unsupported("The selected model does not support structured output");
  if (!Number.isSafeInteger(request.maxTokens) || request.maxTokens < 1)
    throw invalid("Invalid token budget");
  return model;
}

export const badResponse = () =>
  new AppError(502, "provider_response", "The provider returned an invalid or incomplete response");

/** Keep billable counts without attaching provider payloads or parser diagnostics to the failure. */
export function reportedFailure(error: unknown, usage: Usage): ModelFailure {
  let safe = error instanceof AppError ? error : badResponse();
  if (error instanceof Error && error.name === "TimeoutError") safe = providerError(504);
  if (error instanceof Error && error.name === "AbortError")
    safe = new AppError(409, "cancelled", "Model request cancelled");
  return new ModelFailure(safe, usage);
}

export async function withDeadline<T>(
  signal: AbortSignal,
  timeoutMs: number,
  action: (bounded: AbortSignal) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    return await action(AbortSignal.any([signal, timeout]));
  } catch (error) {
    if (error instanceof ModelFailure) throw error;
    signal.throwIfAborted();
    if (timeout.aborted || (error instanceof Error && error.name === "TimeoutError"))
      throw providerError(504);
    throw error;
  }
}

export function providerError(status: number, retryAfter?: number): AppError {
  if (status === 401 || status === 403)
    return authorization("The provider denied access. Check the connection, permissions and model access");
  if (status === 402) return new AppError(402, "quota", "The provider reported a usage limit");
  if (status === 429) return new AppError(429, "rate_limited", "Provider rate limit reached", retryAfter);
  if (status === 408 || status === 504) return new AppError(504, "timeout", "The provider timed out");
  if (status >= 400 && status < 500)
    return unsupported("The provider rejected the request. Check the model, API version and capabilities");
  return new AppError(503, "provider_unavailable", "The provider is unavailable", retryAfter);
}

export async function checkStatus(response: Response): Promise<void> {
  if (response.ok) return;
  await response.body?.cancel();
  const retry = response.headers.get("retry-after");
  const ms = response.headers.get("retry-after-ms") ?? response.headers.get("x-ms-retry-after-ms");
  const seconds =
    retry && !/^\d+(\.\d+)?$/.test(retry) ? (Date.parse(retry) - Date.now()) / 1000 : Number(retry);
  const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
  const reset = exhausted ? Number(response.headers.get("x-ratelimit-reset")) - Date.now() / 1000 : 0;
  const wait = Math.max(seconds || 0, Number(ms) / 1000 || 0, reset || 0);
  // GitHub also uses HTTP 403 for exhausted and secondary rate limits.
  const status = response.status === 403 && (exhausted || wait > 0) ? 429 : response.status;
  throw providerError(status, Number.isFinite(wait) && wait > 0 ? Math.ceil(wait) : undefined);
}

// Bound the actual decoded bytes, not just a possibly absent or compressed Content-Length.
export function bounded(response: Response, maxBytes: number): Response {
  if (!response.body) throw badResponse();
  let bytes = 0;
  return new Response(
    response.body.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > maxBytes) throw badResponse();
          controller.enqueue(chunk);
        },
      }),
    ),
  );
}

export async function readJson(
  response: Response,
  signal: AbortSignal,
  maxBytes = 64 * 1024,
): Promise<unknown> {
  try {
    return await bounded(response, maxBytes).json();
  } catch {
    signal.throwIfAborted();
    throw badResponse();
  }
}
