// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node.js";

// Outlive the test deadline, even after EOF or SIGTERM. This last-resort fuse
// cannot make the exit assertion pass if the SDK merely waits without killing.
setTimeout(() => process.exit(1), 60_000);
const receivedTerm = new Promise((resolve) => process.on("SIGTERM", resolve));
const rpc = createMessageConnection(new StreamMessageReader(process.stdin), new StreamMessageWriter(process.stdout));
rpc.onRequest("connect", () => ({ protocolVersion: 3 }));
rpc.onRequest("ping", async ({ message }) => {
  if (message === "await-sigterm") await receivedTerm;
  return { message: String(process.pid), timestamp: Date.now(), protocolVersion: 3 };
});
rpc.listen();
