// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { JudgeInfrastructureError, type JudgeClient, type JudgeEvaluateRequest } from "shared";
import { ObservationsHandler } from "./observations-handler.js";
import type { HandlerContext, PostProcessorMessage } from "../types.js";

interface CriterionMeta {
  id: string;
  subject?: "run" | "iteration";
  dependsOn?: string[];
}

function verdict(criterionId: string, passed = true) {
  return { criterionId, passed, evaluated: true, feedback: `evidence for ${criterionId}` };
}

function makeCtx(
  doc: unknown,
  metas: CriterionMeta[] = [],
): HandlerContext & { collection: { updateOne: ReturnType<typeof vi.fn> } } {
  const scopedDoc =
    typeof doc === "object" && doc !== null
      ? { projectId: "proj-test", ...doc }
      : doc;
  return {
    blobStorage: {} as HandlerContext["blobStorage"],
    claimId: "owner",
    ownerFilter: {
      _id: "req-1", "run._id": "run-1",
      "run.handlerStatus.pp-observations.status": "processing", "run.handlerStatus.pp-observations.claimId": "owner",
      "run.handlerStatus.pp-atif.status": "done", "run.handlerStatus.pp-atif.claimId": "atif-owner",
    },
    collection: {
      findOne: vi.fn().mockResolvedValue(scopedDoc),
      updateOne: vi.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1 }),
    } as unknown as HandlerContext["collection"] & { updateOne: ReturnType<typeof vi.fn> },
    criteriaCollection: {
      find: vi.fn(({ id }: { id: { $in: string[] } }) => ({
        toArray: vi.fn().mockResolvedValue(metas.filter((m) => id.$in.includes(m.id))),
      })),
    } as unknown as HandlerContext["criteriaCollection"],
    log: vi.fn().mockResolvedValue(undefined),
  };
}

const msg: PostProcessorMessage = { type: "observations", requestId: "req-1", runId: "run-1" };

describe("ObservationsHandler", () => {
  let judge: { evaluate: ReturnType<typeof vi.fn<JudgeClient["evaluate"]>> };

  beforeEach(() => {
    judge = { evaluate: vi.fn(async ({ criteria }: JudgeEvaluateRequest) => ({
      passed: true, feedback: "", criteriaResults: criteria.map((id) => verdict(id)),
    })) };
  });

  it("only reads the claimed attempt and stops when it has been replaced", async () => {
    const ctx = makeCtx(null);
    await new ObservationsHandler(judge).process(msg, ctx);
    expect(ctx.collection.findOne).toHaveBeenCalledWith(ctx.ownerFilter);
    expect(judge.evaluate).not.toHaveBeenCalled();
    expect(ctx.collection.updateOne).not.toHaveBeenCalled();
  });

  it("drops a stale iteration write and stops before judging another turn or the whole run", async () => {
    const ctx = makeCtx({
      observations: ["per_turn", "whole_run"],
      run: { turns: [{ iteration: 1, snapshotUrl: "s://1", atifUrl: "a://1" }, { iteration: 2, snapshotUrl: "s://2", atifUrl: "a://2" }] },
    }, [{ id: "per_turn", subject: "iteration" }, { id: "whole_run", subject: "run" }]);
    // The run was replaced while the first judge call was in flight.
    ctx.collection.updateOne.mockResolvedValueOnce({ matchedCount: 0 });

    await new ObservationsHandler(judge).process(msg, ctx);
    expect(judge.evaluate).toHaveBeenCalledTimes(1);
    expect(ctx.collection.updateOne).toHaveBeenCalledTimes(1);
    expect(ctx.log).toHaveBeenCalledWith("info", expect.stringContaining("dropping observations"));
  });

  it("no-ops when no observations are selected", async () => {
    const ctx = makeCtx({ _id: "req-1", observations: [], run: { turns: [{ iteration: 1, snapshotUrl: "s://1", atifUrl: "a://1" }] } });
    await new ObservationsHandler(judge).process(msg, ctx);
    expect(judge.evaluate).not.toHaveBeenCalled();
    expect(ctx.collection.updateOne).not.toHaveBeenCalled();
  });

  it("reads observations from the request top-level, not run.observations (#1156 regression)", async () => {
    // The API persists selected observation ids at the request top-level
    // (RequestDocument.observations). A doc that only carries the legacy
    // run.observations must be treated as "none selected" → no-op, proving the
    // handler reads the canonical location the submit path actually writes.
    const ctx = makeCtx({
      _id: "req-1",
      run: { observations: ["dep_removed"], turns: [{ iteration: 1, snapshotUrl: "s://1", atifUrl: "a://1" }] },
    });
    await new ObservationsHandler(judge).process(msg, ctx);
    expect(judge.evaluate).not.toHaveBeenCalled();
    expect(ctx.collection.updateOne).not.toHaveBeenCalled();
  });

  describe("subject:iteration", () => {
    it("writes judge criteriaResults to each turn's observationResults and sends atifUrl", async () => {
      judge.evaluate.mockResolvedValue({
        passed: true,
        feedback: "ok",
        criteriaResults: [{ criterionId: "uses_ts", passed: true, feedback: "tsconfig present", evaluated: true }],
      });
      const ctx = makeCtx(
        {
          _id: "req-1",
          observations: ["uses_ts"],
          run: { turns: [{ iteration: 1, snapshotUrl: "s://1", atifUrl: "a://1" }] },
        },
        [{ id: "uses_ts", subject: "iteration" }],
      );

      await new ObservationsHandler(judge).process(msg, ctx);

      expect(judge.evaluate).toHaveBeenCalledWith(
        expect.objectContaining({ snapshotUrl: "s://1", criteria: ["uses_ts"], purpose: "observation", atifUrl: "a://1" }),
      );
      const call = judge.evaluate.mock.calls[0][0];
      expect(call.gate).toBeUndefined();
      expect(call.toolCallsUrl).toBeUndefined();
      expect(call.atifUrls).toBeUndefined();
      expect(ctx.collection.updateOne).toHaveBeenCalledWith(
        { ...ctx.ownerFilter, "run.turns.iteration": 1 },
        { $set: { "run.turns.$.observationResults": [{ criterionId: "uses_ts", passed: true, feedback: "tsconfig present", evaluated: true }] } },
      );
    });

    it("does not substitute a negative verdict for missing evidence", async () => {
      const ctx = makeCtx(
        { _id: "req-1", observations: ["c1"], run: { turns: [{ iteration: 1 }] } },
        [{ id: "c1", subject: "iteration" }],
      );
      await expect(new ObservationsHandler(judge).process(msg, ctx)).rejects.toThrow("Missing snapshot or ATIF");
      expect(judge.evaluate).not.toHaveBeenCalled();
    });

    it("throws on judge infrastructure error so the handler is marked failed", async () => {
      judge.evaluate.mockRejectedValue(new JudgeInfrastructureError("down", { httpStatus: 503 }));
      const ctx = makeCtx(
        { _id: "req-1", observations: ["c1"], run: { turns: [{ iteration: 1, snapshotUrl: "s://1", atifUrl: "a://1" }] } },
        [{ id: "c1", subject: "iteration" }],
      );
      await expect(new ObservationsHandler(judge).process(msg, ctx)).rejects.toThrow("down");
    });
  });

  describe("subject:run", () => {
    it("evaluates ONCE over the merged trajectory and writes run-level observationResults", async () => {
      judge.evaluate.mockResolvedValue({
        passed: true,
        feedback: "ok",
        criteriaResults: [
          { criterionId: "dep_added_then_removed", passed: true, feedback: "left-pad added then removed", evaluated: true },
        ],
      });
      const ctx = makeCtx(
        {
          _id: "req-1",
          observations: ["dep_added_then_removed"],
          run: {
            turns: [
              { iteration: 1, snapshotUrl: "s://1", atifUrl: "a://1" },
              { iteration: 2, snapshotUrl: "s://2", atifUrl: "a://2" },
            ],
          },
        },
        [{ id: "dep_added_then_removed", subject: "run" }],
      );

      await new ObservationsHandler(judge).process(msg, ctx);

      // One judge call, using the FINAL snapshot + EVERY iteration's atif merged.
      expect(judge.evaluate).toHaveBeenCalledTimes(1);
      expect(judge.evaluate).toHaveBeenCalledWith(
        expect.objectContaining({
          snapshotUrl: "s://2",
          criteria: ["dep_added_then_removed"],
          purpose: "observation",
          atifUrls: ["a://1", "a://2"],
        }),
      );
      const call = judge.evaluate.mock.calls[0][0];
      expect(call.atifUrl).toBeUndefined();
      // Written at the RUN level, not on any turn.
      expect(ctx.collection.updateOne).toHaveBeenCalledWith(
        ctx.ownerFilter,
        { $set: { "run.observationResults": [{ criterionId: "dep_added_then_removed", passed: true, feedback: "left-pad added then removed", evaluated: true }] } },
      );
    });

    it("defaults a subject-less observation to run (whole-run evaluation)", async () => {
      judge.evaluate.mockResolvedValue({ passed: false, feedback: "no", criteriaResults: [verdict("legacy_obs", false)] });
      const ctx = makeCtx(
        {
          _id: "req-1",
          observations: ["legacy_obs"],
          run: { turns: [{ iteration: 1, snapshotUrl: "s://1", atifUrl: "a://1" }] },
        },
        [{ id: "legacy_obs" }], // no subject → defaults to run
      );

      await new ObservationsHandler(judge).process(msg, ctx);

      expect(judge.evaluate).toHaveBeenCalledTimes(1);
      const call = judge.evaluate.mock.calls[0][0];
      expect(call.atifUrls).toEqual(["a://1"]);
      expect(ctx.collection.updateOne).toHaveBeenCalledWith(
        ctx.ownerFilter,
        { $set: { "run.observationResults": [verdict("legacy_obs", false)] } },
      );
    });

    it("does not report success when the attempt changes during whole-run evaluation", async () => {
      const ctx = makeCtx({
        observations: ["whole_run"], run: { turns: [{ iteration: 1, snapshotUrl: "s://1", atifUrl: "a://1" }] },
      }, [{ id: "whole_run", subject: "run" }]);
      ctx.collection.updateOne.mockResolvedValueOnce({ matchedCount: 0 });

      await new ObservationsHandler(judge).process(msg, ctx);
      expect(ctx.log).toHaveBeenCalledWith("info", expect.stringContaining("dropping observations"));
      expect(ctx.log).not.toHaveBeenCalledWith("info", expect.stringContaining("observation(s) recorded"));
    });

    it("throws on judge infrastructure error during the run-subject evaluation", async () => {
      judge.evaluate.mockRejectedValue(new JudgeInfrastructureError("down", { httpStatus: 503 }));
      const ctx = makeCtx(
        { _id: "req-1", observations: ["r1"], run: { turns: [{ iteration: 1, snapshotUrl: "s://1", atifUrl: "a://1" }] } },
        [{ id: "r1", subject: "run" }],
      );
      await expect(new ObservationsHandler(judge).process(msg, ctx)).rejects.toThrow("down");
    });
  });

  describe("mixed subjects", () => {
    it("routes iteration and run observations to their respective evaluations", async () => {
      const turns = [
        { iteration: 1, snapshotUrl: "s://1", atifUrl: "a://1", toolCallsUrl: "tools://1" },
        { iteration: 2, snapshotUrl: "s://2", atifUrl: "a://2", toolCallsUrl: "tools://2" },
      ];
      const ctx = makeCtx(
        {
          _id: "req-1",
          observations: ["iter_obs", "run_obs"],
          run: { turns },
        },
        [
          { id: "iter_obs", subject: "iteration" },
          { id: "run_obs", subject: "run" },
        ],
      );

      await new ObservationsHandler(judge).process(msg, ctx);

      // 2 iteration calls (one per turn) + 1 run call = 3 total.
      expect(judge.evaluate).toHaveBeenCalledTimes(3);
      const iterationCalls = judge.evaluate.mock.calls.filter((c) => c[0].criteria.includes("iter_obs"));
      const runCalls = judge.evaluate.mock.calls.filter((c) => c[0].criteria.includes("run_obs"));
      expect(iterationCalls).toHaveLength(2);
      expect(runCalls).toHaveLength(1);
      // The iteration eval only carries the iteration-subject criterion.
      expect(iterationCalls[0][0].criteria).toEqual(["iter_obs"]);
      // History is also a source of tool logs. Check each request (including
      // the first one) cannot expose evidence from any other iteration.
      for (const [index, turn] of turns.entries()) {
        expect(iterationCalls[index][0]).toMatchObject({
          iteration: turn.iteration, conversationHistory: [turn], atifUrl: turn.atifUrl,
        });
      }
      // The run eval only carries the run-subject criterion, merged trajectory.
      expect(runCalls[0][0].criteria).toEqual(["run_obs"]);
      expect(runCalls[0][0].atifUrls).toEqual(["a://1", "a://2"]);
      expect(runCalls[0][0].conversationHistory).toEqual(turns);
    });

    describe("observation DAG", () => {
      const turns = [{ iteration: 1, snapshotUrl: "s://1", atifUrl: "a://1" }, { iteration: 2, snapshotUrl: "s://2", atifUrl: "a://2" }];

      it("resolves shared ancestors before partitioning, batches peers and records each verdict only in its scope", async () => {
        // Only select the run leaf. Its diamond requires a run parent once,
        // then two turn parents on each turn, then one run leaf.
        const ctx = makeCtx({ observations: ["leaf"], run: { turns } }, [
          { id: "leaf", subject: "run", dependsOn: ["a", "b"] },
          { id: "a", subject: "iteration", dependsOn: ["root"] },
          { id: "b", subject: "iteration", dependsOn: ["root"] },
          { id: "root", subject: "run" },
        ]);
        await new ObservationsHandler(judge).process(msg, ctx);

        expect(judge.evaluate.mock.calls.map(([r]) => [r.iteration, r.criteria, r.passedObservationParents])).toEqual([
          [undefined, ["root"], []],
          [1, ["a", "b"], ["root"]],
          [2, ["a", "b"], ["root"]],
          [undefined, ["leaf"], ["a", "b"]],
        ]);
        expect(ctx.criteriaCollection.find).toHaveBeenLastCalledWith({
          projectId: "proj-test", kind: "observation", deletedAt: { $exists: false }, id: { $in: ["root"] },
        }, expect.anything());
        expect(ctx.collection.updateOne).toHaveBeenLastCalledWith(
          ctx.ownerFilter,
          { $set: { "run.observationResults": [verdict("root"), verdict("leaf")] } },
        );
        for (const turn of turns) expect(ctx.collection.updateOne).toHaveBeenCalledWith(
          { ...ctx.ownerFilter, "run.turns.iteration": turn.iteration },
          { $set: { "run.turns.$.observationResults": [verdict("a"), verdict("b")] } },
        );
      });

      it("does not choose any/all for conflicting per-turn prerequisites", async () => {
        const ctx = makeCtx({ observations: ["leaf"], run: { turns } }, [
          { id: "leaf", dependsOn: ["per_turn"] }, { id: "per_turn", subject: "iteration" },
        ]);
        judge.evaluate.mockImplementation(async ({ iteration }: JudgeEvaluateRequest) => ({
          passed: iteration === 1, feedback: "", criteriaResults: [verdict("per_turn", iteration === 1)],
        }));

        await new ObservationsHandler(judge).process(msg, ctx);
        expect(judge.evaluate).toHaveBeenCalledTimes(2);
        expect(ctx.collection.updateOne).toHaveBeenLastCalledWith(expect.anything(), {
          $set: { "run.observationResults": [{
            criterionId: "leaf", passed: false, evaluated: false, feedback: expect.stringContaining("no run aggregation policy"),
          }] },
        });
      });

      it("honors a failed run prerequisite even on a targeted turn, preserving unrelated run results", async () => {
        const unrelated = verdict("unrelated");
        const ctx = makeCtx({ observations: ["per_turn"], run: { turns, observationResults: [unrelated] } }, [
          { id: "per_turn", subject: "iteration", dependsOn: ["whole_run"] }, { id: "whole_run" },
        ]);
        judge.evaluate.mockResolvedValue({ passed: false, feedback: "", criteriaResults: [verdict("whole_run", false)] });

        await new ObservationsHandler(judge).process({ ...msg, iteration: 2 }, ctx);
        expect(judge.evaluate).toHaveBeenCalledTimes(1);
        expect(judge.evaluate).toHaveBeenCalledWith(expect.objectContaining({ criteria: ["whole_run"], conversationHistory: turns }));
        expect(ctx.collection.updateOne).toHaveBeenCalledWith(expect.anything(), {
          $set: { "run.observationResults": [unrelated, verdict("whole_run", false)] },
        });
        expect(ctx.collection.updateOne).toHaveBeenLastCalledWith(
          { ...ctx.ownerFilter, "run.turns.iteration": 2 },
          { $set: { "run.turns.$.observationResults": [{
            criterionId: "per_turn", passed: false, evaluated: false, feedback: expect.stringContaining("'whole_run' failed"),
          }] } },
        );
      });

      it("fails before judging when a required ancestor is absent from the active project catalog", async () => {
        const ctx = makeCtx({ observations: ["leaf"], run: { turns } }, [{ id: "leaf", dependsOn: ["missing"] }]);
        await expect(new ObservationsHandler(judge).process(msg, ctx)).rejects.toThrow("missing");
        expect(judge.evaluate).not.toHaveBeenCalled();
        expect(ctx.collection.updateOne).not.toHaveBeenCalled();
      });

      it("rejects foreign verdicts from an older judge rather than writing them to a turn", async () => {
        const ctx = makeCtx({ observations: ["per_turn"], run: { turns } }, [{ id: "per_turn", subject: "iteration" }]);
        judge.evaluate.mockResolvedValue({ passed: true, feedback: "", criteriaResults: [verdict("per_turn"), verdict("run_parent")] });
        await expect(new ObservationsHandler(judge).process(msg, ctx)).rejects.toThrow("Unexpected observation verdict 'run_parent'");
        expect(ctx.collection.updateOne).not.toHaveBeenCalled();
      });
    });
  });
});
