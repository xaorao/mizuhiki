/**
 * The Mizuhiki API as the sender needs it: three calls. Written to the same shape as the web app's own client
 * (`apps/web/src/lib/api.ts`), so the app's `api` object satisfies `SendApi` as it is.
 */
import { ApiError, SendError } from "./errors";

/** The site whose /deployment.json names the API when the caller gives none. */
export const DEFAULT_SITE = "https://mizuhiki-app.vercel.app";

export interface RequestOpts {
  signal?: AbortSignal | undefined;
}

export interface SendApi {
  get<T>(path: string, o?: RequestOpts): Promise<T>;
  post<T>(path: string, body: unknown, o?: RequestOpts): Promise<T>;
  /** Sealed bytes to the blob store. */
  put<T>(path: string, body: Uint8Array, o?: RequestOpts): Promise<T>;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * An API or site address in its plain form (origin and path, no trailing slash). https only, except for this machine:
 * what travels is sealed and the keys come from QoreChain, but there is no reason to talk to a server in the clear.
 */
export function normalizeBaseUrl(raw: string, what = "API"): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new SendError(
      "usage",
      `"${raw}" is not a web address, so the ${what} could not be reached. Nothing was sent.`,
    );
  }
  if (u.username || u.password)
    throw new SendError("usage", `The ${what} address must not contain a user name or password. Nothing was sent.`);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK.has(u.hostname)))
    throw new SendError(
      "usage",
      `The ${what} address must start with https:// (http:// is only for this machine). Nothing was sent.`,
    );
  return `${u.origin}${u.pathname}`.replace(/\/+$/, "");
}

export interface HttpApiOptions {
  /** A fetch to use instead of the global one (tests, proxies). */
  fetch?: typeof fetch;
  /** Milliseconds one request may take before it is given up on (default 120,000). */
  timeoutMs?: number;
}

/** A SendApi over HTTP. Every failure becomes an ApiError whose words say what happened to the data first. */
export function httpApi(baseUrl: string, opts: HttpApiOptions = {}): SendApi {
  const base = normalizeBaseUrl(baseUrl);
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = opts.timeoutMs ?? 120_000;

  async function request<T>(method: string, path: string, body: unknown, o: RequestOpts | undefined): Promise<T> {
    const headers: Record<string, string> = {};
    let payload: BodyInit | undefined;
    if (body instanceof Uint8Array) {
      headers["content-type"] = "application/octet-stream";
      payload = new Blob([body as Uint8Array<ArrayBuffer>]);
    } else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const signal = o?.signal
      ? AbortSignal.any([o.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, { method, headers, body: payload ?? null, signal });
    } catch (e) {
      if (o?.signal?.aborted) throw e;
      throw new ApiError(
        0,
        "OFFLINE",
        "Mizuhiki could not be reached. Check the connection. Nothing was sent.",
        "unknown",
        {
          cause: e,
        },
      );
    }
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as {
        error?: { code?: string; message?: string; dataState?: string };
      };
      throw new ApiError(
        res.status,
        j.error?.code ?? `HTTP_${String(res.status)}`,
        j.error?.message ?? "Mizuhiki could not do that right now. Nothing was sent. Try again in a minute.",
        j.error?.dataState ?? "unknown",
      );
    }
    return (await res.json()) as T;
  }

  return {
    get: (path, o) => request("GET", path, undefined, o),
    post: (path, body, o) => request("POST", path, body, o),
    put: (path, body, o) => request("PUT", path, body, o),
  };
}

/**
 * The API a site talks to, from its /deployment.json (the file `pnpm verify` reads too). Refuses a site that names
 * none, and an API address that is not https.
 */
export async function discoverApi(
  site: string = DEFAULT_SITE,
  doFetch: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<string> {
  const base = normalizeBaseUrl(site, "site");
  let res: Response;
  try {
    res = await doFetch(`${base}/deployment.json`, {
      signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/json" },
    });
  } catch (e) {
    throw new SendError(
      "retry",
      `${base} could not be reached to find out where its API is. Nothing was sent.`,
      "nothing",
      {
        cause: e,
      },
    );
  }
  if (!res.ok)
    throw new SendError(
      "retry",
      `${base}/deployment.json answered ${String(res.status)}, so the API could not be found. Nothing was sent.`,
    );
  const j = (await res.json().catch(() => null)) as { api?: unknown } | null;
  if (typeof j?.api !== "string" || j.api === "")
    throw new SendError(
      "retry",
      `${base} does not say where its API is (its /deployment.json has no "api"). Pass one with --api. Nothing was sent.`,
    );
  return normalizeBaseUrl(j.api);
}
