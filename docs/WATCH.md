# The live watcher

Checks the deployed product the way a visitor and an owner meet it, on a schedule, and says so when it breaks. Code:
[`tests/testnet/src/watch.ts`](../tests/testnet/src/watch.ts) (the checks), [`watch-logic.ts`](../tests/testnet/src/watch-logic.ts)
(when a failure becomes an alert; unit-tested), [`watch-setup.ts`](../tests/testnet/src/watch-setup.ts) (the page it sends to),
[`tools/watch/launchd.mjs`](../tools/watch/launchd.mjs) (the job on this Mac) and
[`.github/workflows/watch.yml`](../.github/workflows/watch.yml) (the same, from outside).

## What it checks

| Check        | What it asks                                                                                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `deployment` | The site's `/deployment.json` names an https API, this network and this repository's three contracts and code hashes                                                     |
| `site`       | `/`, `/onchain` and the watch page load and say what they should                                                                                                         |
| `api`        | The API named there answers `/health`                                                                                                                                    |
| `cors`       | The API lets the site's origin read it (without this the pages load but every call from the browser fails)                                                               |
| `chain`      | Both QoreChain nodes answer, agree at one block, and that block is recent                                                                                                |
| `contracts`  | Each contract's code on both nodes equals the recorded hash                                                                                                              |
| `send`       | A message is sealed to the watch page `@mzk-livewatch` with the library the command line uses: the same QoreChain checks the app makes first, then the seal and the drop |
| `stored`     | The bytes the API stored for it hash to the id that was sealed, and hold no readable text                                                                                |
| `open`       | With the watch persona's key (this Mac only), the message opens from those stored bytes and says what was sent                                                           |
| `inbox`      | With the same key, the owner's inbox lists it; the watcher then archives it                                                                                              |

The first six are cheap and send nothing. The last four put one real message through the front door; a full run costs the
watch page one ~2 KB item and no chain transaction.

## Setting it up

Done once, already: `pnpm watch:setup` made the watch persona (an account holding two registered keys and the name
`@mzk-livewatch` on testnet, a signed card, a published page with one message block). Its phrase is in `var/personas.json`
under `live-watch` (gitignored, this machine only). It is a normal account on the live deployment: its page is public and
says it is automated.

Run it by hand:

```sh
pnpm watch:live --mode quick --dry-run     # the cheap checks; keeps no state, writes no log, raises no alert
pnpm watch:live --mode full --dry-run      # everything, including one message to the watch page
pnpm watch:live                            # a real run: keeps state, logs, alerts. `auto`: full about once an hour
```

Load it on this Mac, from the main checkout (the job records that checkout's path):

```sh
pnpm watch:launchd
```

It writes `~/Library/LaunchAgents/local.mizuhiki.watch.plist` and loads it: a run now, then every ten minutes. Nothing
loads by itself. `pnpm watch:launchd print` shows the job without installing it; `pnpm watch:launchd uninstall` removes it.

## Alerts

- A check that fails once is not an alert (a node, the tunnel or a slow block can each miss once). Two runs in a row
  raise **one** alert for that check, a reminder follows every six hours while it stays down, and one more when it is back.
  While a message-path check is failing, every ten-minute run does the full path, so a fault is confirmed or cleared at once.
- **A macOS notification** (`osascript`) and a line in `~/Library/Logs/mizuhiki-watch/watch.log` (one JSON line per run;
  `state.json` beside it holds the counts). The notification is shown under Script Editor's name: if none appears, allow
  Script Editor under System Settings, Notifications. NOT VERIFIED: that a banner appears on this Mac (the command succeeds;
  a screen capture two seconds later showed none).
- **A hook, for anything else, off by default.** Set `MZK_WATCH_HOOK` to an executable. When an alert is raised it is run with
  the notice as JSON on its standard input (`{"level":"down"|"recovered","title":…,"body":…}`) and in `MZK_WATCH_LEVEL`,
  `MZK_WATCH_TITLE` and `MZK_WATCH_BODY`. This is where a message to a phone or an e-mail would go; none is configured and
  the watcher sends nothing anywhere. To set it for the job, add the variable under `EnvironmentVariables` in the plist.
- The exit code is 1 when any check that ran failed, so a wrapper can use it.

## From outside, with no secret

`watch.yml` runs the same checks on GitHub every half hour (every six hours it also sends the message and reads the stored
bytes back). It has no secret and no key: it cannot open the message or look in the inbox, and says so (`SKIP`). A failure
turns the run red and GitHub tells whoever watches the workflow runs; nothing else is configured. It is the only check that
runs when this Mac is off or asleep. GitHub delays scheduled runs under load and disables them in a public repository after
60 days without repository activity.

## What it does not cover

- The pages as a browser renders them: the demo script's end-to-end test does that
  (`pnpm --filter @mizuhiki/e2e exec playwright test specs/demo-script.spec.ts`), by hand.
- A watcher that cannot run at all (node moved, the checkout deleted): it logs to `launchd.err.log` and exits 2, and raises
  no alert. The GitHub run is the check on that.
- Payments, the shop, rooms, capsules, replies: not on the path.
