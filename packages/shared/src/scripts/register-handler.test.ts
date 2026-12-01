// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseHandlerDocument, registerHandlerFromYaml } from "./register-handler.js";
import { readHandlerDocument } from "../handler-document.js";

describe("parseHandlerDocument", () => {
  const valid = {
    _id: "pp-example",
    type: "post-process-handler",
    version: 1,
    queue: "pp-example-queue",
    selector: "example",
    autoBackfill: false,
    dependsOn: ["pp-atif"],
  };

  it("accepts a valid handler document", () => {
    expect(parseHandlerDocument(valid)).toEqual(valid);
  });

  it("defaults dependsOn to an empty array when omitted", () => {
    const { dependsOn, ...withoutDeps } = valid;
    expect(parseHandlerDocument(withoutDeps).dependsOn).toEqual([]);
  });

  it("rejects a missing _id", () => {
    expect(() => parseHandlerDocument({ ...valid, _id: "" })).toThrow(/_id/);
  });

  it("rejects a wrong type", () => {
    expect(() => parseHandlerDocument({ ...valid, type: "agent" })).toThrow(/type/);
  });

  it.each(["ab", "a".repeat(64), "Example", "-queue", "queue-", "test--queue"])(
    "rejects a name Azure cannot create: %s", (queue) => {
      expect(() => parseHandlerDocument({ ...valid, queue })).toThrow(/queue/);
    },
  );

  it("rejects a non-numeric version", () => {
    expect(() => parseHandlerDocument({ ...valid, version: "1" })).toThrow(/version/);
  });

  it("rejects a non-boolean autoBackfill", () => {
    expect(() => parseHandlerDocument({ ...valid, autoBackfill: "yes" })).toThrow(
      /autoBackfill/,
    );
  });

  it("rejects a dependsOn that is not an array of strings", () => {
    expect(() => parseHandlerDocument({ ...valid, dependsOn: [1, 2] })).toThrow(
      /dependsOn/,
    );
  });

  it("rejects a non-object input", () => {
    expect(() => parseHandlerDocument("nope")).toThrow(/mapping/);
  });

  it("registers the shipped readout against the shipped ATIF producer", async () => {
    const workers = new URL("../../../../apps/workers/", import.meta.url);
    const readHandler = (path: string) => readHandlerDocument(new URL(path, workers));
    const atif = readHandler("post-processor/handler.yaml");
    const readout = readHandler("readout/handler.yaml");
    expect(readout).toMatchObject({
      _id: "pp-readout",
      type: "experiment-handler",
      dependsOn: [atif._id],
      dependencyMode: "all-runs",
    });
  });
});

describe("registerHandlerFromYaml", () => {
  const manifest = fileURLToPath(new URL("../../../../apps/workers/post-processor/handler.yaml", import.meta.url));

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("sends credentials only on the mutation and fails immediately if they are rejected", async () => {
    vi.stubEnv("SCHEDULER_CONTROL_TOKEN", "test-control");
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetch);

    await expect(registerHandlerFromYaml(manifest, "http://scheduler.test")).rejects.toThrow("HTTP 401");

    const [[healthUrl, healthOptions], [registerUrl, registerOptions]] = fetch.mock.calls;
    expect(healthUrl).toBe("http://scheduler.test/health");
    expect(healthOptions).not.toHaveProperty("headers");
    expect(registerUrl).toBe("http://scheduler.test/handlers/register");
    expect(registerOptions).toMatchObject({
      headers: { Authorization: "Bearer test-control" }, redirect: "error", method: "POST",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not make any calls without a credential", async () => {
    vi.stubEnv("SCHEDULER_CONTROL_TOKEN", undefined);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    await expect(registerHandlerFromYaml(manifest, "http://scheduler.test")).rejects.toThrow("SCHEDULER_CONTROL_TOKEN");
    expect(fetch).not.toHaveBeenCalled();
  });
});
