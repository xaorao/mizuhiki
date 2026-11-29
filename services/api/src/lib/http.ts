import type { FastifyReply } from "fastify";

/** Every error body says what happened to the caller's data first. */
export interface ApiError {
  code: string;
  message: string;
  dataState: "nothing-stored" | "nothing-changed" | "stored" | "unknown";
}

export function fail(
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
  dataState: ApiError["dataState"] = "nothing-changed",
) {
  return reply.code(status).send({ error: { code, message, dataState } satisfies ApiError });
}

export const isAddress = (s: unknown): s is string => typeof s === "string" && /^qor1[02-9ac-hj-np-z]{38}$/.test(s);
export const isHash = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);

/**
 * Per-account limit for routes that read QoreChain before answering. The server's reads share one budget with the
 * public nodes (packages/chain NODE_BUDGET), so no single account may keep them busy for everyone else.
 */
export const CHAIN_READ_LIMIT = { rateLimit: { max: 30, timeWindow: "1 minute" } } as const;
