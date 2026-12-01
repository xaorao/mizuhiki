#!/usr/bin/env node
/** The `mizuhiki` command: real standard streams, real files. The logic is in run.ts. */
import { openAsBlob } from "node:fs";
import { stat } from "node:fs/promises";
import { runCli, type CliIo } from "./run";
import { SendError } from "./errors";

const io: CliIo = {
  out: (t) => process.stdout.write(t),
  err: (t) => process.stderr.write(t),
  stdin: async () => {
    const parts: Buffer[] = [];
    let n = 0;
    for await (const c of process.stdin as AsyncIterable<Buffer>) {
      n += c.length;
      // A message is at most 20,000 characters; this is far past anything that is text to send.
      if (n > 4 * 1024 * 1024)
        throw new SendError(
          "usage",
          "Too much came in on standard input to send as a message. Send it as a file instead. Nothing was sent.",
        );
      parts.push(c);
    }
    return new Uint8Array(Buffer.concat(parts));
  },
  env: process.env,
  cwd: process.cwd(),
  openFile: async (path) => {
    let s;
    try {
      s = await stat(path);
    } catch {
      throw new SendError("usage", `“${path}” cannot be read: no such file. Nothing was sent.`);
    }
    if (!s.isFile()) throw new SendError("usage", `“${path}” is not a file (zip a folder first). Nothing was sent.`);
    return { size: s.size, source: await openAsBlob(path) };
  },
};

process.exitCode = await runCli(process.argv.slice(2), io);
