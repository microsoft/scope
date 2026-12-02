// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const dockerfiles: Record<string, string> = {
  api: "apps/api/Dockerfile",
  judge: "apps/judge/Dockerfile",
  portal: "apps/portal/Dockerfile",
  scheduler: "apps/scheduler/Dockerfile",
  gateway: "apps/gateway/Dockerfile",
  "token-manager": "apps/token-manager/Dockerfile",
  "coder-acp-claude-code": "apps/workers/coder-acp-claude-code/Dockerfile",
  "coder-acp-copilot": "apps/workers/coder-acp-copilot/Dockerfile",
  "coder-acp-copilot-windows": "apps/workers/coder-acp-copilot-windows/Dockerfile.windows",
  "model-scanner-copilot": "apps/model-scanners/copilot/Dockerfile",
  "model-scanner-anthropic": "apps/model-scanners/anthropic/Dockerfile",
  "post-processor": "apps/workers/post-processor/Dockerfile",
  "report-generator": "apps/workers/report-generator/Dockerfile",
  readout: "apps/workers/readout/Dockerfile",
};

it.each(["readout", "all"])("passes real Dockerfiles to az acr build for %s", (target) => {
  // Only az is replaced: exercise the script's real argument handling and parallel fan-out.
  const dir = resolve(`.build-acr-test-${randomUUID()}`);
  const log = join(dir, "calls.jsonl");
  mkdirSync(dir);
  try {
    writeFileSync(join(dir, "az"), `#!/usr/bin/env node
require("node:fs").appendFileSync(process.env.AZ_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
`, { mode: 0o755 });
    execFileSync("bash", ["build-acr.sh", target], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ACR_NAME: "fixture", AZ_LOG: log, npm_config_offline: "true" },
      timeout: 20_000,
    });

    // Validate the effective build context and every (image, Dockerfile) pair, not script text.
    const images = readFileSync(log, "utf8").trim().split("\n").map((line) => {
      const args: string[] = JSON.parse(line);
      expect(args.slice(0, 4)).toEqual(["acr", "build", "--registry", "fixture"]);
      expect(args.at(-1)).toBe(".");
      const tag = args[args.indexOf("--image") + 1];
      const image = /^scoped\/(.+):latest$/.exec(tag)?.[1] ?? "";
      const dockerfile = args[args.indexOf("--file") + 1];
      expect(dockerfile).toBe(dockerfiles[image]);
      expect(statSync(dockerfile).isFile()).toBe(true);
      return image;
    });
    expect(images.sort()).toEqual(target === "all" ? Object.keys(dockerfiles).sort() : ["readout"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 25_000);
