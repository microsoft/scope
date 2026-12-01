// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { registerHandlerFromYaml } from "../packages/shared/src/scripts/register-handler.js";
import { PostProcessor } from "../apps/workers/post-processor/src/post-processor.js";

const root = new URL("../", import.meta.url);

async function read(path: string): Promise<string> {
  return readFile(new URL(path, root), "utf8");
}

describe("readout container configuration", () => {
  it("installs the system CA bundle in development and production stages", async () => {
    const dockerfile = await read("apps/workers/readout/Dockerfile");
    const installs = dockerfile.match(
      /apt-get install -y --no-install-recommends ca-certificates/g,
    );

    expect(installs).toHaveLength(2);
  });

  it("forwards the configured npm registry to readout image builds", async () => {
    const compose = await read("docker-compose.yml");

    for (const service of ["readout-handler", "register-handler-readout"]) {
      expect(compose).toMatch(
        new RegExp(
          `\\n  ${service}:\\n[\\s\\S]*?dockerfile: apps/workers/readout/Dockerfile\\n[\\s\\S]*?args:\\n\\s+<<: \\*npm-build-args`,
        ),
      );
    }
  });

  it("uses the development image for both post-processor registration jobs", async () => {
    const compose = await read("docker-compose.dev.yml");

    for (const service of [
      "register-handler-post-processor",
      "register-handler-taxonomy",
    ]) {
      expect(compose).toMatch(
        new RegExp(`\\n  ${service}:\\n\\s+build:\\n\\s+target: dev`),
      );
    }
  });

  it("installs the handler advertised by the packaged Taxonome registration", async () => {
    // Exercise both startup paths without starting a queue consumer or contacting a scheduler.
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
    const handlers = vi.spyOn(PostProcessor.prototype, "registerHandler");
    vi.spyOn(PostProcessor.prototype, "start").mockResolvedValue();
    vi.stubEnv("SCHEDULER_CONTROL_TOKEN", "test-token");
    vi.stubEnv("APPLICATIONINSIGHTS_CONNECTION_STRING", "");
    vi.stubEnv("OTEL_COLLECTOR_ENDPOINT", "");
    try {
      await import("../apps/workers/post-processor/src/index.js");
      const doc = await registerHandlerFromYaml(
        fileURLToPath(new URL("apps/workers/post-processor/handler.taxonome.yaml", root)),
        "https://scheduler.invalid",
      );
      expect(fetch).toHaveBeenCalledWith(
        "https://scheduler.invalid/handlers/register",
        expect.objectContaining({ method: "POST", body: JSON.stringify(doc) }),
      );
      expect(doc).toMatchObject({ _id: "pp-taxonomy", dependsOn: ["pp-atif"], queue: "post-processor-queue" });
      expect(handlers).toHaveBeenCalledWith(expect.objectContaining({
        type: doc.selector, version: doc.version, autoBackfill: doc.autoBackfill,
      }));
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });
});
