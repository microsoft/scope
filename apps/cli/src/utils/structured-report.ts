// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

const PRETTY_PRINT_LIMIT = 64 * 1024;

/** Keep the usual pretty JSON for small reports, without trusting Content-Length to bound memory. */
async function* formatJson(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array | string> {
  let prefix: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of source) {
    if (!chunk.byteLength) continue;
    size += chunk.byteLength;
    if (size <= PRETTY_PRINT_LIMIT) {
      prefix.push(chunk);
      continue;
    }

    // Forward original bytes, including any UTF-8 character split across chunks.
    if (prefix.length) {
      yield Buffer.concat(prefix);
      prefix = [];
    }
    yield chunk;
  }
  if (size <= PRETTY_PRINT_LIMIT) {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(Buffer.concat(prefix)));
    yield JSON.stringify(parsed, null, 2);
  }
  yield "\n";
}

/** Stream one successful structured artifact through stdout without closing it. */
export async function printStructuredReport(response: Response, output: Writable = process.stdout): Promise<void> {
  if (!response.body) throw new Error("Missing structured report body");
  // Piping directly with end:false can resolve before the last stdout write fails.
  // Finish our own sink only after stdout has acknowledged every byte.
  const sink = new Writable({
    write(chunk: Buffer, encoding, done) { output.write(chunk, encoding, done); },
  });
  const onError = (error: Error) => sink.destroy(error);
  const onClose = () => sink.destroy(new Error("Output stream closed"));
  output.once("error", onError);
  output.once("close", onClose);
  try {
    await pipeline(response.body, formatJson, sink);
  } finally {
    output.off("error", onError);
    output.off("close", onClose);
  }
}
