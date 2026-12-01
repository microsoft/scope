// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// Pipe to `node --input-type=module` in the production image's service WORKDIR.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { CopilotClient } from "@github/copilot-sdk";
import { copilotCliConnection, withCopilotRuntime } from "shared/copilot-runtime";

const connection = copilotCliConnection(import.meta.resolve);
const cliDir = dirname(connection.path);
const cli = JSON.parse(readFileSync(join(cliDir, "package.json"), "utf8"));
assert.equal(cli.name, "@github/copilot");
assert.match(readFileSync(join(cliDir, "LICENSE.md"), "utf8"), /GitHub Copilot CLI License/i);

// Loading Koffi exercises the actual native addon, not just package resolution.
const sdkRequire = createRequire(import.meta.resolve("@github/copilot-sdk"));
assert.equal(sdkRequire("koffi").sizeof("int"), 4);
const client = new CopilotClient({ connection, useLoggedInUser: false });
const status = await withCopilotRuntime(client, async () => {
  await client.start();
  return client.getStatus();
});
assert.equal(status.version, cli.version);
assert.ok(status.protocolVersion > 0);
console.log(`CLI ${status.version}, protocol ${status.protocolVersion}; exit confirmed, CLI license present, Koffi loaded`);
