// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// Local stdio peer for SDK lifecycle tests only. No inference or networking.
const fs = require("node:fs");
const { createRequire } = require("node:module");
const { createMessageConnection, StreamMessageReader, StreamMessageWriter } =
  createRequire(require.resolve("@github/copilot-sdk"))("vscode-jsonrpc/node");

const rpc = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout),
);
rpc.onRequest("connect", () => ({ protocolVersion: 3 }));
rpc.onRequest("ping", ({ message }) => ({ message, timestamp: Date.now() }));
rpc.onRequest("models.list", () => ({ models: [{ id: "local-fixture" }] }));
rpc.listen();

fs.writeFileSync("pid", String(process.pid));
process.on("SIGTERM", () => fs.writeFileSync("term-received", ""));
// Let the test release its own child without signaling a PID. A failed
// assertion or dead test runner cannot leave the fixture running indefinitely.
setInterval(() => {
  if (fs.existsSync("allow-exit")) process.exit(0);
}, 10);
setTimeout(() => process.exit(1), 10_000);
