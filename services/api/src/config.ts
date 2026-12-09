import { z } from "zod";

const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  API_PORT: z.coerce.number().int().default(4000),
  API_HOST: z.string().default("127.0.0.1"),
  DATABASE_URL: z.string().default("postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki"),
  BLOB_DIR: z.string().default("var/blobs"),
  /**
   * The web app's origin: CORS, and the SIWQ domain and uri. A comma-separated list serves one API to several sites
   * (a local copy and a hosted one); the first is the default.
   */
  WEB_ORIGIN: z.string().default("http://localhost:3000"),
  /** Largest sealed object accepted in one request. Files arrive as 4 MiB chunks plus overhead. */
  MAX_BLOB_BYTES: z.coerce
    .number()
    .int()
    .default(4 * 1024 * 1024 + 64 * 1024),
  /** Proof-of-work bits required on anonymous drops. */
  POW_BITS: z.coerce.number().int().min(0).max(28).default(16),
  /** Days a dropped envelope is kept (spec 5.7: "We delete the sealed copy after N days"). */
  DROP_RETENTION_DAYS: z.coerce.number().int().default(30),
  SESSION_HOURS: z.coerce.number().int().default(12),
  /** Web Push (spec 5.17): this server's VAPID key pair, made by `pnpm --filter @mizuhiki/api push:keys`. */
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().optional(),
  /** Wait between the last needed contact answering and pieces being released to a new device (spec 5.13: 48 hours). */
  RECOVERY_DELAY_SECONDS: z.coerce
    .number()
    .int()
    .min(0)
    .default(48 * 3600),
  /**
   * Reverse proxies in front of the API whose X-Forwarded-For is trusted (security review L3). 0 when the API
   * faces clients directly; behind one proxy, 1, or every per-network limit would see one address for everyone.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  /**
   * Which connecting addresses may be such a proxy: "loopback" (a tunnel on this machine) and/or exact addresses,
   * comma-separated. A request from anywhere else is taken at its own address, whatever it claims.
   */
  TRUST_PROXY_FROM: z.string().default("loopback"),
  /**
   * A shared secret the hosted web app's server sends with its own public reads (page, form, product lookups), so
   * every visitor's page load is not counted against the hosting provider's one address. Unset: no such allowance.
   */
  INTERNAL_READ_KEY: z.string().min(32).optional(),
  /**
   * Starter grants (ARCHITECTURE 8h): the testnet sponsor account's 24 words. Unset, grants are off and sign-up shows
   * the faucet. Testnet only; never a phrase that holds real value.
   */
  SPONSOR_PHRASE: z.string().optional(),
  /** Test QOR sent once to a new account, in uqor. Sign-up spends about 60,000 (its two key registrations); 200,000 leaves room. */
  /** Setup spends about 0.06 test QOR; the rest pays for sending the name claim from the account itself if the relay
   * holds it back (ARCHITECTURE 8l): one window and one EVM action, whose up-front gas cost is about 0.15. */
  STARTER_GRANT_UQOR: z.coerce.number().int().min(1).max(5_000_000).default(300_000),
  /** Grants a day across everyone, and per network address. */
  STARTER_DAILY_CAP: z.coerce.number().int().min(0).default(300),
  STARTER_PER_IP_DAY: z.coerce.number().int().min(0).default(5),
  /** Grant requests per network address in 10 minutes, before any other check. */
  STARTER_REQUESTS_PER_10MIN: z.coerce.number().int().min(1).default(6),
  /** Proof-of-work bits on a grant request: a few seconds of browser work, nothing for one person. */
  STARTER_POW_BITS: z.coerce.number().int().min(0).max(28).default(18),
  /**
   * The relay (ARCHITECTURE 8j): the testnet relay account's 24 words. It sends every signed contract action from
   * its own EVM window, so no user account ever opens one. Unset, the relay is off. Testnet only.
   */
  RELAY_PHRASE: z.string().optional(),
  /** Signed actions relayed a day per signed-in account, per network address, and across everyone. */
  RELAY_PER_ACCOUNT_DAY: z.coerce.number().int().min(0).default(100),
  RELAY_PER_IP_DAY: z.coerce.number().int().min(0).default(300),
  RELAY_DAILY_CAP: z.coerce.number().int().min(0).default(5000),
  /** The two unsigned calls (a name commitment, finalising a capsule) have a small budget of their own. */
  RELAY_UNSIGNED_PER_ACCOUNT_DAY: z.coerce.number().int().min(0).default(20),
  RELAY_UNSIGNED_DAILY_CAP: z.coerce.number().int().min(0).default(1000),
  /** Name reservations sent without a session (sign-up, before the account has a key), per network address a day. */
  RELAY_ANON_PER_IP_DAY: z.coerce.number().int().min(0).default(10),
  /** The keepers' own daily budget (escrow payouts and refunds, recovery releases), outside every other cap. */
  RELAY_KEEPER_DAILY_CAP: z.coerce.number().int().min(0).default(5000),
  /**
   * A capsule owner's safety actions (check in, refuse a release, cancel, release now): per account only, never held
   * back by the network or global limits, and sent down to a lower balance than other calls.
   */
  RELAY_PROTECT_PER_ACCOUNT_DAY: z.coerce.number().int().min(0).default(50),
  /** Safety actions a day across everyone and per network address: they keep a budget of their own. */
  RELAY_PROTECT_DAILY_CAP: z.coerce.number().int().min(0).default(3000),
  RELAY_PROTECT_PER_IP_DAY: z.coerce.number().int().min(0).default(300),
  /** Safety actions each owner may have relayed a day before the overall and network caps apply to them at all. */
  RELAY_PROTECT_GUARANTEED: z.coerce.number().int().min(0).default(10),
  /** Queue places only safety actions may take, so a busy queue never turns away a check-in or a refusal. */
  RELAY_PROTECT_SLOTS: z.coerce.number().int().min(0).default(5),
  /** Test QOR the relay keeps back for safety actions: other calls stop below it. */
  RELAY_RESERVE_UQOR: z.coerce.number().int().min(0).default(2_000_000),
  /** Calls waiting to be sent at once, beyond which the relay answers that it is busy. */
  RELAY_QUEUE_MAX: z.coerce.number().int().min(1).default(25),
  /** Largest gas one relayed call may use. */
  RELAY_MAX_GAS: z.coerce.number().int().min(100_000).default(2_000_000),
  /** Relay requests per signed-in account (or, unsigned, per network address) per minute. */
  RELAY_REQUESTS_PER_MIN: z.coerce.number().int().min(1).default(30),
});

export type Config = z.infer<typeof Env>;
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cfg = Env.parse(env);
  if (webOrigins(cfg).length === 0) throw new Error("WEB_ORIGIN must name at least one origin");
  if (cfg.RELAY_PROTECT_SLOTS >= cfg.RELAY_QUEUE_MAX)
    throw new Error("RELAY_PROTECT_SLOTS must be smaller than RELAY_QUEUE_MAX, or ordinary actions get no place");
  for (const o of webOrigins(cfg))
    if (new URL(o).origin !== o)
      throw new Error(`WEB_ORIGIN must list bare origins like https://example.com, not ${o}`);
  return cfg;
}

/** Every web origin this API serves, in the order given. */
export function webOrigins(cfg: Pick<Config, "WEB_ORIGIN">): string[] {
  return cfg.WEB_ORIGIN.split(",")
    .map((o) => o.trim())
    .filter(Boolean);
}

/**
 * The origin a sign-in message is bound to: the requesting site when it is one we serve, otherwise the first. A
 * message is only ever bound to a listed origin, so a site not on the list cannot get one naming itself.
 */
export function webOriginFor(cfg: Pick<Config, "WEB_ORIGIN">, requestOrigin: string | undefined): string {
  const list = webOrigins(cfg);
  return requestOrigin && list.includes(requestOrigin) ? requestOrigin : (list[0] ?? "http://localhost:3000");
}
