/**
 * The web app's client for services/api. Every failure becomes an ApiFailure
 * whose message says what happened to the person's data first.
 */
import { configureFinishedCapsules, configureRelay } from "@mizuhiki/chain/hooks";
import { MizuhikiError, sha256Hex } from "@mizuhiki/core";
import { OFFLINE_TEXT, SERVER_UNREACHABLE_TEXT, deviceOffline } from "./networkWords";

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://127.0.0.1:4000";

// Browsers call QoreChain's REST, CometBFT RPC and EVM JSON-RPC directly, never through our server: each answers
// with CORS headers on every route the app uses, errors included (checked 2026-11-29), and each visitor then has the
// public hosts' per-address budget to themselves (ARCHITECTURE 8k).
// Contract actions go through the API's relay (ARCHITECTURE 8j): the account signs, the relay sends and pays, and no
// account of ours ever opens an EVM window. The session getter is set by the account provider once unlocked.
if (typeof window !== "undefined") configureRelay(`${API_URL}/relay`);
// Released and cancelled capsules never change: once both nodes agree on one, this browser keeps it, so a reload does
// not read it again.
if (typeof window !== "undefined")
  configureFinishedCapsules({
    get: (k) => {
      try {
        return localStorage.getItem(`mzk:capsule-final:${k}`);
      } catch {
        return null;
      }
    },
    set: (k, v) => {
      try {
        localStorage.setItem(`mzk:capsule-final:${k}`, v);
      } catch {
        // Storage refused: kept in memory only.
      }
    },
  });

export class ApiFailure extends Error {
  readonly status: number;
  readonly code: string;
  readonly dataState: string;
  constructor(status: number, code: string, message: string, dataState: string) {
    super(message);
    this.name = "ApiFailure";
    this.status = status;
    this.code = code;
    this.dataState = dataState;
  }
}

export interface ApiOpts {
  token?: string | undefined;
  signal?: AbortSignal | undefined;
  /** Extra request headers (a recovery request's secret). */
  headers?: Record<string, string> | undefined;
  /**
   * Let the request finish after the tab closes (fetch keepalive). Browsers allow 64 KiB of such bodies in flight
   * per page, so a larger body is sent as an ordinary request.
   */
  keepalive?: boolean | undefined;
}

/** Below the browsers' 64 KiB budget for keepalive bodies, with room for another small one. */
export const KEEPALIVE_MAX_BYTES = 60_000;

async function request<T>(method: string, path: string, body: unknown, o: ApiOpts, raw = false): Promise<T> {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  let payload: BodyInit | undefined;
  let size = 0;
  if (body instanceof Uint8Array) {
    headers["content-type"] = "application/octet-stream";
    payload = new Blob([body as Uint8Array<ArrayBuffer>]);
    size = body.length;
  } else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
    size = new TextEncoder().encode(payload).length;
  }
  const keepalive = !!o.keepalive && size <= KEEPALIVE_MAX_BYTES;
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method,
      headers,
      body: payload ?? null,
      signal: o.signal ?? null,
      ...(keepalive ? { keepalive } : {}),
    });
  } catch (e) {
    if (o.signal?.aborted) throw e;
    // Only a device that is offline is told to check its connection; a server that did not answer is ours.
    throw new ApiFailure(0, "OFFLINE", deviceOffline() ? OFFLINE_TEXT : SERVER_UNREACHABLE_TEXT, "unknown");
  }
  if (!res.ok) {
    const j = (await res.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string; dataState?: string };
    };
    throw new ApiFailure(
      res.status,
      j.error?.code ?? `HTTP_${res.status}`,
      j.error?.message ?? "Mizuhiki could not do that right now. Nothing changed. Try again in a minute.",
      j.error?.dataState ?? "unknown",
    );
  }
  if (raw) return new Uint8Array(await res.arrayBuffer()) as T;
  return (await res.json()) as T;
}

export const api = {
  get: <T>(path: string, o: ApiOpts = {}) => request<T>("GET", path, undefined, o),
  post: <T>(path: string, body: unknown, o: ApiOpts = {}) => request<T>("POST", path, body, o),
  put: <T>(path: string, body: unknown, o: ApiOpts = {}) => request<T>("PUT", path, body, o),
  patch: <T>(path: string, body: unknown, o: ApiOpts = {}) => request<T>("PATCH", path, body, o),
  del: <T>(path: string, o: ApiOpts = {}, body?: unknown) => request<T>("DELETE", path, body, o),
  bytes: (path: string, o: ApiOpts = {}) => request<Uint8Array>("GET", path, undefined, o, true),
  /**
   * A sealed blob by its content address. Refused unless its SHA-256 is the hash asked for: a server that answers with
   * other bytes under a hash (to make the owner's knot and digits vouch for a swapped item) is caught here, everywhere.
   */
  blob: async (hash: string, o: ApiOpts = {}): Promise<Uint8Array> => {
    const bytes = await request<Uint8Array>("GET", `/blobs/${hash}`, undefined, o, true);
    if (sha256Hex(bytes) !== hash.toLowerCase())
      throw new MizuhikiError(
        "TAMPERED",
        "Our server sent something other than the sealed item asked for. Nothing was opened.",
        { dataState: "unreadable-here" },
      );
    return bytes;
  },
};

export const mediaUrl = (hash: string): string => `${API_URL}/media/${hash}`;
