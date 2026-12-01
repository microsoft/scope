// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// Local stdio peer for SDK lifecycle tests only. No inference or networking.
const fs = require("node:fs");
const { createRequire } = require("node:module");
const { createMessageConnection, StreamMessageReader, StreamMessageWriter, ResponseError } =
  createRequire(require.resolve("@github/copilot-sdk"))("vscode-jsonrpc/node");

const rpc = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout),
);
rpc.onRequest("connect", () => ({ protocolVersion: 3 }));
rpc.onRequest("ping", ({ message }) => ({ message, timestamp: Date.now() }));
rpc.onRequest("models.list", () => ({ models: [{ id: "local-fixture" }] }));
rpc.onRequest("session.create", () => { throw new ResponseError(-32000, "Unauthorized fixture session"); });
rpc.listen();

fs.writeFileSync("pid", String(process.pid));
// A healthy test must force-stop this child; SIGTERM is not enough.
process.on("SIGTERM", () => {});
setTimeout(() => process.exit(1), 10_000);
