// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it } from "vitest";
import { inspectTaxonomyMember, taxonomyReportRun, type TaxonomyAttempt } from "./taxonomy-member.js";

const pin = { taxonomyRevisionId: "rev", ref: "catalog@r1", contentSha256: "a".repeat(64) };
const target = { ...pin, experimentId: "exp", experimentExecutionId: "exec" };
const run: TaxonomyAttempt = { _id: "run", status: "done", taxonomyTarget: target };

it("keeps live/retryable producers pending but exposes missing archived attempts and terminal failures", () => {
  expect(inspectTaxonomyMember(run, true, pin, "exp").state).toBe("pending");
  expect(inspectTaxonomyMember(run, false, pin, "exp").state).toBe("missing");
  expect(inspectTaxonomyMember(undefined, false, pin, "exp").state).toBe("missing");
  const failed = { status: "failed" as const, updatedAt: new Date(), error: "failed", taxonomyExecutionId: "exec" };
  expect(inspectTaxonomyMember({ ...run, handlerStatus: { "pp-taxonomy": failed } }, true, pin, "exp"))
    .toMatchObject({ state: "runtime-failure", error: "failed" });
  expect(inspectTaxonomyMember({ ...run, handlerStatus: { "pp-taxonomy": failed } }, true, pin, "unrelated").state).toBe("pending");
  expect(inspectTaxonomyMember({ ...run, handlerStatus: { "pp-atif": failed } }, true, pin, "exp").state).toBe("runtime-failure");
  expect(inspectTaxonomyMember({ ...run, handlerStatus: { "pp-taxonomy": { ...failed, status: "done" } } },
    true, pin, "exp").state).toBe("missing");
});

it("groups equivalent historical tasks together without collapsing profile revisions or exact run identities", () => {
  const request = { scenario: { task: "Same immutable task", criteria: [] }, profileId: "profile", profileVersionId: "v1" };
  const first = taxonomyReportRun("r1", "q1", request);
  const second = taxonomyReportRun("r2", "q2", request);
  expect(first.scenario.id).toBe(second.scenario.id);
  expect(first.id).not.toBe(second.id);
  expect(first.profile.id).toBe("v1");
  expect(taxonomyReportRun("r3", "q3", { ...request, profileVersionId: "v2" }).profile.id).toBe("v2");
});
