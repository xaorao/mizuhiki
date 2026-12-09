import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config";
import { runMigrations } from "@mizuhiki/db";
import { setOneNodeConsent } from "@mizuhiki/chain";
import { buildServer } from "./server";
import { sweepBlobs } from "./routes/blobs";
import { sweepRoomBatches } from "./routes/rooms";
import { sweepRelayLog } from "./routes/relay";
import { sweepReplyStatus } from "./routes/replies";
import { remindCheckIns } from "./lib/reminders";
import { keepEscrow } from "./lib/escrowKeeper";
import { keepRecovery } from "./lib/recoveryKeeper";

// Local secrets (for example ANTHROPIC_API_KEY) live in services/api/.env.local,
// which git ignores. Values already in the environment win.
const localEnv = fileURLToPath(new URL("../.env.local", import.meta.url));
if (existsSync(localEnv)) process.loadEnvFile(localEnv);

const cfg = loadConfig();
await runMigrations(cfg.DATABASE_URL);
const { app, ctx, close } = await buildServer(cfg);
// The API's own chain reads guard its own rules; people's browsers check what they rely on themselves (ARCHITECTURE
// 8k). So when one QoreChain node is down the API goes on with the other, and says so in its log.
setOneNodeConsent(({ missing }) => {
  app.log.warn({ missing }, "only one QoreChain node answered; reading from the other alone");
  return Promise.resolve(true);
});
await app.listen({ port: cfg.API_PORT, host: cfg.API_HOST });
const sweep = setInterval(() => {
  sweepRoomBatches(ctx.db).catch((e: unknown) => app.log.error(e, "room sweep failed"));
  sweepBlobs(ctx).catch((e: unknown) => app.log.error(e, "blob sweep failed"));
  sweepRelayLog(ctx.db).catch((e: unknown) => app.log.error(e, "relay log sweep failed"));
  sweepReplyStatus(ctx.db).catch((e: unknown) => app.log.error(e, "reply status sweep failed"));
}, 10 * 60_000);
const reminders = setInterval(() => {
  remindCheckIns(ctx.db, ctx.push).catch((e: unknown) => app.log.error(e, "check-in reminders failed"));
}, 60 * 60_000);
// The contracts' keepers, through this API's own relay (ARCHITECTURE 8s): the shop escrow pays sellers and gives
// undelivered orders back once it allows it (W7.4); the spare key's releases are recorded and contacts told (W7.5).
const relayUrl = cfg.RELAY_PHRASE ? `http://127.0.0.1:${String(cfg.API_PORT)}/relay` : null;
let keeping = false;
const keeper = setInterval(() => {
  if (keeping) return;
  keeping = true;
  keepEscrow(ctx.db, relayUrl, ctx.keeperToken, app.log)
    .catch((e: unknown) => app.log.error(e, "escrow keeper failed"))
    .then(() => keepRecovery(ctx.db, relayUrl, ctx.keeperToken, ctx.push, app.log))
    .catch((e: unknown) => app.log.error(e, "recovery keeper failed"))
    .finally(() => (keeping = false));
}, 3 * 60_000);
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    clearInterval(sweep);
    clearInterval(keeper);
    clearInterval(reminders);
    // Finish requests in flight for up to 10 seconds, then exit whatever is still open (a socket, a long poll), so
    // the port is always freed for the next start.
    setTimeout(() => process.exit(0), 10_000).unref();
    void close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
