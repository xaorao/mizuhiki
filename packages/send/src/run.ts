/**
 * The `mizuhiki` command line: `mizuhiki send @name <file|-> [--message text]`. All the checking and sealing is the
 * library's (`resolveRecipient`, `sendSealed`); this file reads arguments and files, says what is happening, and turns
 * every outcome into an exit code. Input and output are passed in, so every path is testable without a process.
 */
import { parseArgs } from "node:util";
import { basename, extname, resolve } from "node:path";
import { fromUtf8 } from "@mizuhiki/core";
import { DEFAULT_SITE, discoverApi, httpApi, normalizeBaseUrl, type SendApi } from "./api";
import { SendError, asSendError, type SendErrorKind } from "./errors";
import {
  CHAIN,
  parseName,
  parseRecipientAddress,
  resolveAddress,
  resolveRecipient,
  type ChainReads,
  type Recipient,
} from "./resolve";
import { SEND_STEP_LABEL, keysCheckedLine, sendSealed, type SendFile, type SendStep } from "./send";
import pkg from "../package.json" with { type: "json" };

export const EXIT = { ok: 0, failed: 1, usage: 2, notFound: 3, refused: 4, retry: 5, rejected: 6 } as const;

const EXIT_OF: Record<SendErrorKind, number> = {
  usage: EXIT.usage,
  "not-found": EXIT.notFound,
  refused: EXIT.refused,
  retry: EXIT.retry,
  rejected: EXIT.rejected,
  unexpected: EXIT.failed,
};

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
  /** Everything on standard input. */
  stdin: () => Promise<Uint8Array>;
  env: Record<string, string | undefined>;
  cwd: string;
  /** A file to send, read lazily: refuses anything that is not a readable file. */
  openFile: (path: string) => Promise<{ size: number; source: Blob }>;
  /** Test hooks: where the API is, a connection to it, and the QoreChain reads. */
  discover?: (site: string) => Promise<string>;
  connect?: (apiUrl: string) => SendApi;
  chain?: ChainReads;
}

const HELP = `mizuhiki ${pkg.version}: seal a message or files to a Mizuhiki @name or any QoreChain address, from anywhere

Usage
  mizuhiki send <@name | qor1… | 0x…> [file ...] [--message text]
  mizuhiki check <@name | qor1… | 0x…>

  send   Check the recipient against QoreChain, seal what you give it on this machine, and drop it in their inbox.
         A file is sent as a file. "-" reads standard input as the message text. Give a file, "-", --message, or all.
         An address with no Mizuhiki account is sealed to the ML-KEM-1024 key it registered on QoreChain alone;
         its holder collects it at /open with a QoreChain wallet.
  check  Run the same checks and say whether the recipient can be sent to. Nothing is sealed or sent.

Options
  -m, --message <text>   A note to send with the files, or on its own
      --contact <text>   A name or way to reach you, sealed with the message (only they see it)
      --api <url>        The Mizuhiki API (default: the one ${DEFAULT_SITE}/deployment.json names)
      --site <url>       Find the API from this site's /deployment.json instead
      --allow-one-node   Go on when only one of QoreChain's two public nodes answers (the receipt says so)
      --json             Print the receipt as JSON on standard output
  -q, --quiet            Print no progress lines
  -h, --help             Show this text
  -v, --version          Show the version

Environment: MIZUHIKI_API, MIZUHIKI_SITE (the same as --api and --site).

Exit codes
  0 sent (or, for check, can be sent to)      4 a check failed: the page, card or keys do not match QoreChain
  1 an unexpected error                       5 could not check or send right now: try again
  2 the command or its input is wrong         6 the server would not take it (anti-spam, rate limit, closed)
  3 no such page, or it takes no messages

Nothing is sent unless every check passes. What is sent is sealed here; the server holds bytes it cannot open.
`;

const TYPES: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
export const typeOfFile = (name: string): string => TYPES[extname(name).toLowerCase()] ?? "application/octet-stream";

const fmtBytes = (n: number): string =>
  n < 1024
    ? `${String(n)} B`
    : n < 1024 ** 2
      ? `${String(Math.round(n / 1024))} KB`
      : `${(n / 1024 ** 2).toFixed(1)} MB`;

/** The text of standard input, which must be UTF-8 text (anything else is a file to name and send as one). */
function stdinText(bytes: Uint8Array): string {
  try {
    return fromUtf8(bytes);
  } catch {
    throw new SendError(
      "usage",
      "What came in on standard input is not text. Save it as a file and send the file. Nothing was sent.",
    );
  }
}

interface Parsed {
  command: "send" | "check";
  name: string;
  files: string[];
  message: string | undefined;
  contact: string | undefined;
  api: string | undefined;
  site: string | undefined;
  allowOneNode: boolean;
  json: boolean;
  quiet: boolean;
}

function parse(argv: string[]): Parsed | "help" | "version" {
  const { values, positionals } = (() => {
    try {
      return parseArgs({
        args: argv,
        allowPositionals: true,
        strict: true,
        options: {
          message: { type: "string", short: "m" },
          contact: { type: "string" },
          api: { type: "string" },
          site: { type: "string" },
          "allow-one-node": { type: "boolean" },
          json: { type: "boolean" },
          quiet: { type: "boolean", short: "q" },
          help: { type: "boolean", short: "h" },
          version: { type: "boolean", short: "v" },
        },
      });
    } catch (e) {
      throw new SendError("usage", `${(e as Error).message}. Try: mizuhiki --help. Nothing was sent.`);
    }
  })();
  if (values.help || positionals[0] === "help") return "help";
  if (values.version) return "version";
  const [command, name, ...files] = positionals;
  if (command !== "send" && command !== "check")
    throw new SendError(
      "usage",
      command === undefined
        ? "Say what to do: mizuhiki send @name <file>. Try: mizuhiki --help. Nothing was sent."
        : `“${command}” is not a command. Use send or check. Try: mizuhiki --help. Nothing was sent.`,
    );
  if (!name) throw new SendError("usage", `Name who to ${command} to: mizuhiki ${command} @name. Nothing was sent.`);
  if (command === "check" && (files.length > 0 || values.message !== undefined))
    throw new SendError("usage", "check takes only a name: it seals and sends nothing. Nothing was sent.");
  if (files.filter((f) => f === "-").length > 1)
    throw new SendError("usage", "Standard input (-) can be used once. Nothing was sent.");
  return {
    command,
    name,
    files,
    message: values.message,
    contact: values.contact,
    api: values.api,
    site: values.site,
    allowOneNode: values["allow-one-node"] === true,
    json: values.json === true,
    quiet: values.quiet === true,
  };
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  try {
    const p = parse(argv);
    if (p === "help") {
      io.out(HELP);
      return EXIT.ok;
    }
    if (p === "version") {
      io.out(`${pkg.version}\n`);
      return EXIT.ok;
    }
    const say = (line: string) => {
      if (!p.quiet) io.err(`${line}\n`);
    };
    // An @name, or a qor1… / 0x… address (W7.3).
    const address = parseRecipientAddress(p.name);
    const name = address ? "" : parseName(p.name);
    const who = address ?? `@${name}`;

    // What to send, read before anything is checked: a missing file should not cost two QoreChain reads.
    let text = p.message;
    const files: SendFile[] = [];
    for (const f of p.files) {
      if (f === "-") {
        if (text !== undefined)
          throw new SendError(
            "usage",
            "Give the text once: either --message or - for standard input. Nothing was sent.",
          );
        text = stdinText(await io.stdin());
        continue;
      }
      const path = resolve(io.cwd, f);
      const opened = await io.openFile(path);
      files.push({ name: basename(path), type: typeOfFile(path), source: opened.source });
    }
    if (p.command === "send" && text === undefined && files.length === 0)
      throw new SendError(
        "usage",
        "Nothing to send: give a file, - for standard input, or --message. Nothing was sent.",
      );

    // Where the API is.
    const apiUrl = p.api ?? io.env.MIZUHIKI_API ?? undefined;
    const site = p.site ?? io.env.MIZUHIKI_SITE ?? DEFAULT_SITE;
    const url = apiUrl !== undefined ? normalizeBaseUrl(apiUrl) : await (io.discover ?? discoverApi)(site);
    const api = (io.connect ?? ((u: string) => httpApi(u)))(url);
    const chain = io.chain ?? CHAIN;
    const onOneNode = p.allowOneNode
      ? (q: { missing: string }) => {
          say(
            `Only one QoreChain node answered (${q.missing} did not). Going on, because you passed --allow-one-node.`,
          );
          return Promise.resolve(true);
        }
      : undefined;

    say(`Checking ${who} on QoreChain...`);
    const ro = { chain, sites: [new URL(site).host], ...(onOneNode ? { onOneNode } : {}) };
    const to: Recipient = address ? await resolveAddress(api, address, ro) : await resolveRecipient(api, name, ro);
    if (to.via === "address")
      say(
        `  ${to.address}: ${to.mode === "mlkem" ? "no Mizuhiki card, so sealed to its ML-KEM-1024 key on QoreChain alone" : to.mode === "reader" ? "its reader card is signed by its keys on QoreChain" : "its Mizuhiki card matches QoreChain"}`,
      );
    else say(`  @${to.name} is ${to.displayName}, ${to.address}`);
    say(`  keys checked: ${keysCheckedLine({ nodes: to.keyCheck.nodes, block: Number(to.keyCheck.height) })}`);

    if (p.command === "check") {
      io.out(
        p.json
          ? `${JSON.stringify({ name: to.name, address: to.address, displayName: to.displayName, keysChecked: { nodes: to.keyCheck.nodes, block: Number(to.keyCheck.height) }, pageVersion: to.pageVersion, takesFiles: to.limits.allowFiles, maxFileMB: to.limits.maxFileMB, mode: to.mode ?? "hybrid" }, null, 2)}\n`
          : `${who} can be sent to. Nothing was sealed or sent.\n`,
      );
      return EXIT.ok;
    }

    let last: SendStep | undefined;
    const receipt = await sendSealed({
      api,
      to,
      chain,
      ...(text !== undefined ? { text } : {}),
      ...(p.contact !== undefined ? { contact: p.contact } : {}),
      files,
      ...(onOneNode ? { onOneNode } : {}),
      onStep: (s) => {
        // Reading the keys was said above, as "Checking @name on QoreChain".
        if (s === "keys" || s === last) return;
        last = s;
        say(`${SEND_STEP_LABEL[s]}...`);
      },
    });

    if (p.json) {
      io.out(`${JSON.stringify(receipt, null, 2)}\n`);
    } else {
      io.out(
        [
          receipt.to.name
            ? `Sealed for ${receipt.to.displayName} (@${receipt.to.name}). Only they can open it.`
            : `Sealed for ${receipt.to.address}. Only its key can open it.`,
          `  sealed with   ${receipt.mode === "mlkem" ? "ML-KEM-1024 alone, to the key this address registered on QoreChain" : "ML-KEM-1024 and X25519"}`,
          `  envelope      ${receipt.hash}`,
          `  readers       ${String(receipt.readers)}`,
          `  files         ${String(receipt.files)}${receipt.files > 0 ? ` (${fmtBytes(receipt.bytes)} sealed)` : ""}`,
          `  keys checked  ${keysCheckedLine(receipt.keysChecked)}`,
          `  kept until    ${receipt.expiresAt.slice(0, 10)}`,
          "",
        ].join("\n"),
      );
    }
    return EXIT.ok;
  } catch (e) {
    const err = e instanceof SendError ? e : asSendError(e, "This could not be sealed and sent. Nothing was sent.");
    io.err(`mizuhiki: not sent. ${err.message}\n`);
    if (err.left === "pieces")
      io.err("Some sealed pieces of your files were uploaded; the server deletes them within a day.\n");
    return EXIT_OF[err.kind];
  }
}
