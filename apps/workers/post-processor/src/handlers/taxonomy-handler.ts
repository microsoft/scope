// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { JudgeClient, isRetryableJudgeError } from "shared";
import type { ConversationTurn, CriterionResult, CriterionSubject } from "shared";
import type { PostProcessHandler, PostProcessorMessage, HandlerContext } from "../types.js";
import { POST_PROCESSOR_VERSION } from "../version.js";

/** Minimal shape of the request document fields this handler reads/writes. */
interface RequestDoc {
  projectId: string;
  /** Observation-criteria ids selected at submit. Stored at the request
   *  top-level by the API (see RequestDocument.observations / issue #1156),
   *  NOT under `run` — the run subdocument only carries per-turn results. */
  observations?: string[];
  run?: {
    _id?: string;
    turns?: ConversationTurn[];
  };
}

/** Minimal projection of a criterion needed to route by evaluation granularity. */
interface CriterionMeta {
  id: string;
  subject?: CriterionSubject;
}

/**
 * Taxonomy Handler (pp-taxonomy): records boolean observations.
 *
 * Each selected observation criterion is routed by its `subject` (#1156):
 *
 * - **`subject:"iteration"`** — evaluated on each iteration in isolation against
 *   that turn's snapshot + ATIF; written to `turn.observationResults` (mirrors
 *   gate `criteriaResults`).
 * - **`subject:"run"`** (the observation default) — evaluated ONCE against the
 *   whole run: the final iteration's snapshot + the MERGED trajectory of every
 *   iteration's ATIF (`atifUrls`) + the full conversation history; written to the
 *   run-level `run.observationResults`. This is what makes cross-iteration
 *   behavior (e.g. a dependency added in one turn and removed in another) visible.
 *
 * Reuses the judge service; never gates, never steers the agent. Empty/absent
 * `observations` → no-op. pp-taxonomy is dispatched exactly once per run (the
 * scheduler never sets `message.iteration`), so the run-subject branch runs once
 * with no idempotency guard.
 */
export class TaxonomyHandler implements PostProcessHandler {
  readonly type = "taxonomy";
  readonly version = POST_PROCESSOR_VERSION;
  readonly autoBackfill = true;
  private readonly judge: JudgeClient;

  constructor(judge?: JudgeClient, judgeUrl = process.env.JUDGE_URL || process.env.JUDGE_SERVICE_URL || "http://localhost:3002") {
    this.judge = judge ?? new JudgeClient(judgeUrl);
  }

  async process(message: PostProcessorMessage, ctx: HandlerContext): Promise<void> {
    const { requestId, runId } = message;

    const attempt: Record<string, unknown> = { _id: requestId, "run._id": runId };
    const doc = await ctx.collection.findOne<RequestDoc>(attempt);
    if (!doc) {
      await ctx.log("info", `Run ${runId} is no longer current, stopping taxonomy evaluation`);
      return;
    }
    const observations = doc.observations ?? [];
    const turns = doc.run?.turns ?? [];
    const projectId = doc.projectId;

    if (observations.length === 0) {
      await ctx.log("info", "No observations selected, skipping taxonomy evaluation");
      return;
    }
    if (turns.length === 0) {
      await ctx.log("info", "No turns found, skipping taxonomy evaluation");
      return;
    }
    if (!projectId) {
      throw new Error(`Request '${requestId}' is missing projectId`);
    }

    // Resolve each selected observation's evaluation granularity. A missing/unknown
    // subject defaults to "run" (the observation default), so legacy criteria authored
    // before the `subject` field get whole-run evaluation.
    const metas = (await ctx.criteriaCollection
      .find(
        { projectId, id: { $in: observations } },
        { projection: { id: 1, subject: 1 } } as any,
      )
      .toArray()) as unknown as CriterionMeta[];
    const subjectById = new Map(metas.map((m) => [m.id, m.subject]));
    const iterationObs = observations.filter((id) => subjectById.get(id) === "iteration");
    const runObs = observations.filter((id) => subjectById.get(id) !== "iteration");

    if (await this.evaluateIterationObservations(iterationObs, turns, message, projectId, ctx)) {
      await this.evaluateRunObservations(runObs, turns, message, projectId, ctx);
    }
  }

  /** Per-iteration observations → `turn.observationResults` (one judge call per turn). */
  private async evaluateIterationObservations(
    iterationObs: string[],
    turns: ConversationTurn[],
    message: PostProcessorMessage,
    projectId: string,
    ctx: HandlerContext,
  ): Promise<boolean> {
    if (iterationObs.length === 0) return true;

    const { iteration, requestId, runId } = message;
    const turnsToProcess = iteration ? turns.filter((t) => t.iteration === iteration) : turns;
    let processedCount = 0;

    for (const turn of turnsToProcess) {
      if (!turn.snapshotUrl) {
        await ctx.log("info", `Iteration ${turn.iteration}: no snapshot, skipping`);
        continue;
      }

      try {
        const result = await this.judge.evaluate({
          snapshotUrl: turn.snapshotUrl,
          criteria: iterationObs,
          purpose: "observation",
          // The judge also loads tool-call logs from history. Never expose a
          // sibling turn (including a future turn) to an iteration observation.
          conversationHistory: [turn],
          iteration: turn.iteration,
          ...(turn.atifUrl ? { atifUrl: turn.atifUrl } : {}),
          requestId,
          projectId,
        });

        const observationResults: CriterionResult[] = result.criteriaResults ?? [];

        const write = await ctx.collection.updateOne(
          { _id: requestId, "run._id": runId, "run.turns.iteration": turn.iteration } as any,
          { $set: { "run.turns.$.observationResults": observationResults } } as any,
        );
        if (write.matchedCount === 0) {
          await ctx.log("info", `Run ${runId} or iteration ${turn.iteration} no longer matches; dropping observations and stopping`);
          return false;
        }

        processedCount++;
        await ctx.log("info", `Iteration ${turn.iteration}: ${observationResults.length} observations recorded`);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (isRetryableJudgeError(err)) {
          await ctx.log("error", `Iteration ${turn.iteration}: judge infrastructure error, failing handler: ${errMsg}`);
          throw err;
        }
        await ctx.log("warn", `Iteration ${turn.iteration}: observation evaluation failed: ${errMsg}`);
      }
    }

    await ctx.log(
      "info",
      `Iteration-subject evaluation complete: ${processedCount}/${turnsToProcess.length} iterations processed`,
    );
    return true;
  }

  /**
   * Whole-run observations → `run.observationResults` (one judge call over the
   * merged trajectory). Skipped when a single-iteration dispatch is requested
   * (forward-compat: a whole-run eval needs every turn). Today `message.iteration`
   * is never set, so this runs once per run.
   */
  private async evaluateRunObservations(
    runObs: string[],
    turns: ConversationTurn[],
    message: PostProcessorMessage,
    projectId: string,
    ctx: HandlerContext,
  ): Promise<void> {
    if (runObs.length === 0) return;
    const { iteration, requestId, runId } = message;
    if (iteration) {
      await ctx.log(
        "info",
        `Skipping ${runObs.length} run-subject observation(s): single-iteration dispatch cannot evaluate the whole run`,
      );
      return;
    }

    const turnsWithSnapshot = turns.filter((t) => t.snapshotUrl);
    const finalTurn = turnsWithSnapshot[turnsWithSnapshot.length - 1];
    if (!finalTurn?.snapshotUrl) {
      await ctx.log("info", "No turn with a snapshot, skipping run-subject observations");
      return;
    }

    // Merge every iteration's ATIF into one whole-run trajectory.
    const atifUrls = turns
      .map((t) => t.atifUrl)
      .filter((u): u is string => typeof u === "string" && u.length > 0);

    try {
      const result = await this.judge.evaluate({
        snapshotUrl: finalTurn.snapshotUrl,
        criteria: runObs,
        purpose: "observation",
        conversationHistory: turns,
        ...(atifUrls.length > 0 ? { atifUrls } : {}),
        requestId,
        projectId,
      });

      const runObservationResults: CriterionResult[] = result.criteriaResults ?? [];

      const write = await ctx.collection.updateOne(
        { _id: requestId, "run._id": runId } as any,
        { $set: { "run.observationResults": runObservationResults } } as any,
      );
      if (write.matchedCount === 0) {
        await ctx.log("info", `Run ${runId} no longer matches; dropping observations and stopping`);
        return;
      }

      await ctx.log(
        "info",
        `Run-subject evaluation complete: ${runObservationResults.length} whole-run observation(s) recorded over ${atifUrls.length} merged trajectory(ies)`,
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (isRetryableJudgeError(err)) {
        await ctx.log("error", `Run-subject: judge infrastructure error, failing handler: ${errMsg}`);
        throw err;
      }
      await ctx.log("warn", `Run-subject observation evaluation failed: ${errMsg}`);
    }
  }
}
