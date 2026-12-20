import type { Config } from "./core.js";
import { AppError, forbidden, invalid } from "./errors.js";

export function endpoint(config: Pick<Config, "allowedOrigins">, value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid("Enter a valid service URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search) {
    throw invalid("Use HTTPS without embedded credentials, query or fragment");
  }
  if (!config.allowedOrigins.includes(url.origin)) {
    throw new AppError(
      403,
      "origin_not_allowed",
      "This service origin has not been approved by the operator",
    );
  }
  return url;
}

/** Only for fixed provider URLs or operator-approved endpoints. */
export async function request(url: URL | string, init: RequestInit = {}): Promise<Response> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 30000);
  const signal = init.signal ? AbortSignal.any([timeout.signal, init.signal]) : timeout.signal;
  try {
    const response = await fetch(url, { ...init, redirect: "manual", signal });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw forbidden();
    }
    return response;
  } catch (error) {
    if (error instanceof AppError) throw error;
    init.signal?.throwIfAborted();
    if (timeout.signal.aborted) throw new AppError(504, "timeout", "The remote service timed out");
    throw new AppError(503, "unavailable", "Could not reach the remote service");
  } finally {
    // The caller's execution deadline, not the connection timeout, bounds streamed bodies.
    if (init.signal) clearTimeout(timer);
    else timer.unref();
  }
}
