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
  expect(inspectTaxonomyMember({ ...run, handlerStatus: { "pp-atif": { ...failed, version: 1 } } },
    true, pin, "exp", { version: 1, autoBackfill: true }).state).toBe("runtime-failure");
  expect(inspectTaxonomyMember({ ...run, handlerStatus: { "pp-taxonomy": { ...failed, status: "done" } } },
    true, pin, "exp").state).toBe("missing");
});

it("keeps upgrade-eligible ATIF failures pending but does not hide current terminal failures", () => {
  const failed = { ...run, handlerStatus: { "pp-atif": { status: "failed" as const, version: 1, error: "Old failure" } } };
  expect(inspectTaxonomyMember(failed, true, pin, "exp", { version: 2, autoBackfill: true }).state).toBe("pending");
  expect(inspectTaxonomyMember(failed, true, pin, "exp").state).toBe("pending");
  expect(inspectTaxonomyMember(failed, true, pin, "exp", { version: 1, autoBackfill: true }).state).toBe("runtime-failure");
  expect(inspectTaxonomyMember(failed, true, pin, "exp", { version: 2, autoBackfill: false }).state).toBe("runtime-failure");
  expect(inspectTaxonomyMember({ ...failed, handlerStatus: { "pp-atif": { status: "failed" } } },
    true, pin, "exp", { version: 1, autoBackfill: false }).state).toBe("pending");
  expect(inspectTaxonomyMember(failed, false, pin, "exp", { version: 2, autoBackfill: true }).state).toBe("runtime-failure");
  expect(inspectTaxonomyMember({ ...failed, errorCode: "cancelled-while-paused" }, true, pin, "exp",
    { version: 2, autoBackfill: true }).state).toBe("runtime-failure");
});

it("groups equivalent historical tasks together without collapsing profile revisions or exact run identities", () => {
  const request = { scenario: { task: "Same immutable task", criteria: [] }, profileId: "profile", profileVersionId: "v1" };
  const first = taxonomyReportRun("r1", "q1", request);
  const second = taxonomyReportRun("r2", "q2", request);
  const modern = taxonomyReportRun("r4", "q4", { ...request, taskPromptId: "document-uuid-not-content-key" });
  expect(first.scenario.id).toBe(second.scenario.id);
  expect(modern.scenario.id).toBe(first.scenario.id);
  expect(first.id).not.toBe(second.id);
  expect(first.profile.id).toBe("v1");
  expect(taxonomyReportRun("r3", "q3", { ...request, profileVersionId: "v2" }).profile.id).toBe("v2");
});
