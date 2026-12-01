// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// Pipe into `node --input-type=module` in the production API image's WORKDIR.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPortalCopilotClient } from "./dist/copilot-client-pool.js";

const cli = new URL("../", import.meta.resolve("@github/copilot/sdk"));
const manifest = JSON.parse(await readFile(new URL("package.json", cli), "utf8"));
assert.equal(manifest.name, "@github/copilot");
assert.equal(manifest.version, "1.0.63");
assert.match(await readFile(new URL("LICENSE.md", cli), "utf8"), /GitHub Copilot CLI License/i);
const sdk = import.meta.resolve("@github/copilot-sdk");
assert.equal(JSON.parse(await readFile(new URL("../package.json", sdk), "utf8")).version, "1.0.24");
assert.equal(createRequire(sdk)("koffi").sizeof("int"), 4);

const root = await mkdtemp(join(tmpdir(), "scope-portal-runtime-smoke-"));
await mkdir(join(root, "workspace"));
await mkdir(join(root, "copilot-home"));
const client = createPortalCopilotClient(root);
try {
  await client.start();
  const status = await client.getStatus();
  assert.equal(status.version, manifest.version);
  assert.ok(status.protocolVersion > 0);
  console.log(`SDK 1.0.24, CLI ${status.version}, protocol ${status.protocolVersion}; Koffi loaded and CLI license present`);
} finally {
  await client.forceStop();
  await rm(root, { recursive: true, force: true });
}
console.log("Owned CLI exit confirmed; no credentials, session or inference used.");
