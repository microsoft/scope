// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { JudgeClient, type ConversationTurn, type CriterionResult, type JudgeEvaluateRequest } from "shared";
import type { PostProcessHandler, PostProcessorMessage, HandlerContext } from "../types.js";
import { POST_PROCESSOR_VERSION } from "../version.js";
import { planObservations, unmetPrerequisite, type ObservationScope } from "./observation-plan.js";

/** Request-level selection and the claimed attempt's stored evidence/results. */
interface RequestDoc {
  projectId: string;
  observations?: string[];
  run?: { turns?: ConversationTurn[]; observationResults?: CriterionResult[] };
}

/** Build the evidence payload once for each scope. In particular, history is
 * also a source of tool logs — never send sibling turns to a turn evaluation. */
function evidenceByScope(turns: ConversationTurn[]) {
  type Evidence = Pick<JudgeEvaluateRequest, "snapshotUrl" | "conversationHistory" | "iteration" | "atifUrl" | "atifUrls">;
  const scopes = new Map<ObservationScope, Evidence>();
  const atifUrls: string[] = [];
  let finalSnapshot: string | undefined;
  for (const turn of turns) {
    if (turn.atifUrl) atifUrls.push(turn.atifUrl);
    if (!turn.snapshotUrl) continue;
    finalSnapshot = turn.snapshotUrl;
    scopes.set(turn.iteration, {
      snapshotUrl: turn.snapshotUrl, iteration: turn.iteration, conversationHistory: [turn],
      ...(turn.atifUrl ? { atifUrl: turn.atifUrl } : {}),
    });
  }
  if (finalSnapshot) scopes.set("run", {
    snapshotUrl: finalSnapshot, conversationHistory: turns, ...(atifUrls.length ? { atifUrls } : {}),
  });
  return scopes;
}

/** Evaluate the observation DAG against per-turn or whole-run evidence. No
 * verdict (including an unevaluated child) ever gates or steers a coding run. */
export class TaxonomyHandler implements PostProcessHandler {
  readonly type = "taxonomy";
  readonly version = POST_PROCESSOR_VERSION;
  readonly autoBackfill = true;
  private readonly judge: JudgeClient;

  constructor(judge?: JudgeClient, judgeUrl = process.env.JUDGE_URL || process.env.JUDGE_SERVICE_URL || "http://localhost:3002") {
    this.judge = judge ?? new JudgeClient(judgeUrl);
  }

  /** Fail closed on missing, foreign, or duplicate verdicts. In particular
   * an older judge must not put an expanded run ancestor onto a turn. */
  private async evaluateBatch(request: JudgeEvaluateRequest): Promise<CriterionResult[]> {
    const response = await this.judge.evaluate(request);
    const verdicts = response.criteriaResults ?? [];
    const expected = new Set(request.criteria);
    for (const verdict of verdicts) {
      if (!expected.delete(verdict.criterionId)) throw new Error(`Unexpected observation verdict '${verdict.criterionId}'`);
    }
    if (expected.size) throw new Error(`Missing observation verdict(s): ${[...expected].join(", ")}`);
    return verdicts;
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
    if (!observations.length || !turns.length) {
      await ctx.log("info", "No observations or turns, skipping taxonomy evaluation");
      return;
    }
    const { projectId } = doc;
    if (!projectId) throw new Error(`Request '${requestId}' is missing projectId`);

    const iterations = turns.map((t) => t.iteration);
    const { waves, plan } = await planObservations(ctx.criteriaCollection, projectId, observations, iterations, message.iteration);
    const evidence = evidenceByScope(turns);
    const results = new Map<ObservationScope, Map<string, CriterionResult>>();
    for (const turn of turns) {
      if (!turn.snapshotUrl) await ctx.log("info", `Iteration ${turn.iteration}: no snapshot, skipping`);
    }

    // Keep only fresh verdicts in the dependency ledger. The judge may batch
    // independent peers but must not expand them back to ancestors in other scopes.
    for (const wave of waves) {
      for (const [scope, payload] of evidence) {
        const nodes = wave.filter((n) => n.scopes.has(scope));
        if (!nodes.length) continue;
        const recorded = results.get(scope) ?? new Map<string, CriterionResult>();
        results.set(scope, recorded);

        const ready: string[] = [];
        const passedParents = new Set<string>();
        for (const node of nodes) {
          const reason = unmetPrerequisite(node, scope, plan, iterations, results);
          if (reason) {
            const feedback = `Skipped: ${reason}`;
            recorded.set(node.id, { criterionId: node.id, evaluated: false, passed: false, feedback });
            await ctx.log("info", `Observation '${node.id}' (${scope}): ${feedback}`);
          } else {
            ready.push(node.id);
            for (const parent of node.dependsOn ?? []) passedParents.add(parent);
          }
        }

        if (ready.length) {
          const verdicts = await this.evaluateBatch({
            ...payload, requestId, projectId, criteria: ready, purpose: "observation",
            passedObservationParents: [...passedParents],
          });
          for (const verdict of verdicts) recorded.set(verdict.criterionId, verdict);
        }

        // A targeted dispatch may need to refresh a subset of another scope
        // (e.g. a run prerequisite). Preserve its unrelated persisted results.
        const turn = scope === "run" ? undefined : payload.conversationHistory[0];
        const previous = message.iteration === undefined ? [] :
          (scope === "run" ? doc.run?.observationResults : turn?.observationResults) ?? [];
        const updated = [...previous.filter((r) => !recorded.has(r.criterionId)), ...recorded.values()];
        const filter = scope === "run" ? attempt : { ...attempt, "run.turns.iteration": scope };
        const path = scope === "run" ? "run.observationResults" : "run.turns.$.observationResults";
        const write = await ctx.collection.updateOne(filter, { $set: { [path]: updated } });
        if (!write.matchedCount) {
          await ctx.log("info", `Run ${runId} (${scope}) no longer matches; dropping observations and stopping`);
          return;
        }
        await ctx.log("info", `Run ${runId} (${scope}): ${updated.length} observation(s) recorded`);
      }
    }
  }
}
