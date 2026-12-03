// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import type { RunState } from "@/types";
import { deriveEnrichmentStatus } from "./enrichment";

const completed: RunState = { _id: "r1", attemptNumber: 1, status: "done" };

describe("deriveEnrichmentStatus", () => {
  it("uses the legacy scalar when there is no per-handler status", () => {
    expect(deriveEnrichmentStatus(undefined)).toBeUndefined();
    expect(deriveEnrichmentStatus(completed)).toBeUndefined();
    expect(deriveEnrichmentStatus({ ...completed, postProcessorStatus: "done" })).toBe("done");
    expect(deriveEnrichmentStatus({ ...completed, handlerStatus: {}, postProcessorStatus: "queued" })).toBe("queued");
  });

  it.each(["queued", "processing"] as const)("keeps polling while another handler is %s", (status) => {
    // A terminal scalar or sibling handler should not hide in-flight work.
    const run: RunState = {
      ...completed,
      postProcessorStatus: "done",
      handlerStatus: { "pp-atif": { status: "failed" }, other: { status } },
    };
    expect(deriveEnrichmentStatus(run)).toBe("processing");
  });

  it.each(["done", "failed"] as const)("reports %s once all recorded handlers are terminal", (status) => {
    const run: RunState = {
      ...completed,
      postProcessorStatus: "processing",
      handlerStatus: { "pp-atif": { status }, other: { status: "done" } },
    };
    expect(deriveEnrichmentStatus(run)).toBe(status);
  });
});
