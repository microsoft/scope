// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { parseHandlerDocument } from "./register-handler.js";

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
    async function readHandler(path: string) {
      return parseHandlerDocument(parseYaml(await readFile(new URL(path, workers), "utf8")));
    }
    const atif = await readHandler("post-processor/handler.yaml");
    const readout = await readHandler("readout/handler.yaml");
    expect(readout).toMatchObject({
      _id: "pp-readout",
      type: "experiment-handler",
      dependsOn: [atif._id],
      dependencyMode: "all-runs",
    });
  });
});
