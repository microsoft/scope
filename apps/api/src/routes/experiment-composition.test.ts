// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteContext } from "../route-context.js";
import { newPendingRequest, resolveSubmissionConfig } from "./requests/submission-config.js";
import { prepareSubmissionHarness } from "./requests/submission-harness.js";
import { ExperimentRequestInputSchema, prepareExperimentRequests } from "./experiment-composition.js";

vi.mock("./requests/submission-harness.js", () => ({ prepareSubmissionHarness: vi.fn() }));
vi.mock("./requests/submission-config.js", async original => {
  const module = await original<typeof import("./requests/submission-config.js")>();
  return { ...module, resolveSubmissionConfig: vi.fn(), newPendingRequest: vi.fn() };
});

describe("taxonomy composition baseline designation", () => {
  const materialize = vi.fn(async () => ({}));
  const context = {} as RouteContext;
  const now = new Date();
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prepareSubmissionHarness).mockResolvedValue(materialize as never);
    vi.mocked(resolveSubmissionConfig).mockImplementation(async (_ctx, _project, entry) => ({
      fields: { profileId: entry.profileId, profileVersionId: entry.profileId ? `${entry.profileId}@1` : undefined },
    }) as Awaited<ReturnType<typeof resolveSubmissionConfig>>);
    vi.mocked(newPendingRequest).mockImplementation((_ctx, fields) => ({
      ...fields, _id: "q", run: { _id: "r", status: "pending" },
    }) as ReturnType<typeof newPendingRequest>);
  });
  const entry = (profileId?: string, variations?: string[]) => ExperimentRequestInputSchema.parse({
    scenario: { name: "Scenario", task: "Task", criteria: [] }, profileId, profileVariations: variations,
    ...(!profileId ? { workerType: "worker" } : {}),
  });

  it("designates the original base once, independently of variations and repetitions", async () => {
    const output = await prepareExperimentRequests(context, "p", "e",
      [entry("base", ["other"]), entry("base")], now);
    expect(output.baseline).toEqual({ profileId: "base", profileVersionId: "base@1" });
    expect(output.requests.map(request => request.profileVersionId)).toEqual(["base@1", "other@1", "base@1"]);
  });

  it("rejects conflicting designated bases before materialization", async () => {
    await expect(prepareExperimentRequests(context, "p", "e", [entry("base"), entry("other")], now))
      .rejects.toMatchObject({ status: 400 });
    expect(materialize).not.toHaveBeenCalled();
    expect(newPendingRequest).not.toHaveBeenCalled();
  });

  it("takes the canonical lineage from the resolved configuration, not the spelling of an explicit version", async () => {
    vi.mocked(resolveSubmissionConfig).mockResolvedValue({
      fields: { profileId: "base", profileVersionId: "opaque@imported@123" },
    } as Awaited<ReturnType<typeof resolveSubmissionConfig>>);
    const output = await prepareExperimentRequests(context, "p", "e", [entry("base")], now,
      { deriveBaseline: true, baseline: "opaque@imported@123" });
    expect(output.baseline).toEqual({ profileId: "base", profileVersionId: "opaque@imported@123" });
  });

  it("does not derive a baseline for an addition or an empty composition", async () => {
    const output = await prepareExperimentRequests(context, "p", "e", [entry("base"), entry("other")], now, { deriveBaseline: false });
    expect(output.requests).toHaveLength(2);
    expect(output.baseline).toBeUndefined();
    expect((await prepareExperimentRequests(context, "p", "e", [], now)).requests).toEqual([]);
  });

  it("rejects a variation with no resolved version before materializing any member", async () => {
    vi.mocked(resolveSubmissionConfig)
      .mockResolvedValueOnce({ fields: { profileId: "base", profileVersionId: "base@1" } } as Awaited<ReturnType<typeof resolveSubmissionConfig>>)
      .mockResolvedValueOnce({ fields: { profileId: "other" } } as Awaited<ReturnType<typeof resolveSubmissionConfig>>);
    await expect(prepareExperimentRequests(context, "p", "e", [entry("base", ["other"])], now, { deriveBaseline: false }))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining("exact profile version") });
    expect(materialize).not.toHaveBeenCalled();
    expect(newPendingRequest).not.toHaveBeenCalled();
  });
});
