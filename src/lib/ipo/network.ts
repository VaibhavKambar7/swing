export const IPO_OFFICIAL_HOSTS = new Set([
  "www.sebi.gov.in",
  "sebi.gov.in",
  "www.nseindia.com",
  "nseindia.com",
  "nsearchives.nseindia.com",
  "archives.nseindia.com",
  "www.bseindia.com",
  "bseindia.com",
  "api.bseindia.com",
]);

export const IPO_SOURCE_HOSTS = new Set(["rahulgokhale.in"]);

export class IpoNetworkError extends Error {
  constructor(
    public readonly code: string,
    public readonly retryable: boolean,
    public readonly httpStatus?: number,
  ) {
    super(`IPO network request failed: ${code}`);
    this.name = "IpoNetworkError";
  }
}

export function validateAllowedIpoUrl(
  input: string | URL,
  allowedHosts: ReadonlySet<string>,
  base?: string | URL,
): URL | null {
  try {
    const url = input instanceof URL ? new URL(input.href) : new URL(input, base);
    const hostname = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
    if (url.port && url.port !== "443") return null;
    if (!allowedHosts.has(hostname)) return null;
    return url;
  } catch {
    return null;
  }
}

export function validateOfficialIpoUrl(input: string | URL, base?: string | URL): URL | null {
  return validateAllowedIpoUrl(input, IPO_OFFICIAL_HOSTS, base);
}

export type BoundedFetchOptions = {
  fetcher?: typeof fetch;
  signal?: AbortSignal;
  allowedHosts: ReadonlySet<string>;
  maxBytes: number;
  timeoutMs?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
};

export type BoundedFetchResult = {
  url: URL;
  bytes: Uint8Array;
  contentType: string;
  status: number;
};

// Redirects are followed manually so every hop is re-validated against the
// exact host allowlist before any bytes are read from it.
export async function fetchBoundedIpoResource(
  inputUrl: string,
  options: BoundedFetchOptions,
): Promise<BoundedFetchResult> {
  const fetcher = options.fetcher ?? fetch;
  const maxRedirects = options.maxRedirects ?? 5;
  const timeoutMs = options.timeoutMs ?? 20000;
  const deadline = Date.now() + timeoutMs;
  let current = validateAllowedIpoUrl(inputUrl, options.allowedHosts);

  if (!current) throw new IpoNetworkError("UNSAFE_URL", false);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    options.signal?.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new IpoNetworkError("FETCH_TIMEOUT", true);
    const timeout = AbortSignal.timeout(remaining);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetcher(current, {
        method: "GET",
        redirect: "manual",
        cache: "no-store",
        signal,
        headers: {
          Accept: "application/octet-stream, application/pdf, text/html, application/json;q=0.9",
          ...options.headers,
        },
      });
    } catch {
      if (options.signal?.aborted) throw options.signal.reason ?? new Error("Aborted");
      throw new IpoNetworkError("FETCH_TIMEOUT", true);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (hop >= maxRedirects) throw new IpoNetworkError("TOO_MANY_REDIRECTS", false, response.status);
      if (!location) throw new IpoNetworkError("INVALID_REDIRECT", false, response.status);
      const next = validateAllowedIpoUrl(location, options.allowedHosts, current);
      if (!next) throw new IpoNetworkError("UNSAFE_REDIRECT", false, response.status);
      current = next;
      continue;
    }

    if (!response.ok) {
      const status = response.status;
      await response.body?.cancel().catch(() => undefined);
      throw new IpoNetworkError(
        status === 429 || status >= 500 ? "HTTP_RETRYABLE" : "HTTP_ERROR",
        status === 408 || status === 429 || status >= 500,
        status,
      );
    }

    const reader = response.body?.getReader();
    if (!reader) throw new IpoNetworkError("EMPTY_RESPONSE", true);
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > options.maxBytes) throw new IpoNetworkError("RESPONSE_TOO_LARGE", false);
        chunks.push(value);
      }
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      if (error instanceof IpoNetworkError) throw error;
      if (options.signal?.aborted) throw options.signal.reason ?? new Error("Aborted");
      throw new IpoNetworkError("FETCH_TIMEOUT", true);
    } finally {
      await reader.cancel().catch(() => undefined);
    }

    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      url: current,
      bytes,
      contentType: response.headers.get("content-type")?.toLowerCase() ?? "",
      status: response.status,
    };
  }

  throw new IpoNetworkError("TOO_MANY_REDIRECTS", false);
}
