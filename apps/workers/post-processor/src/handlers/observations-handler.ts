// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { JudgeClient, readHandlerDocument, type ConversationTurn, type CriterionResult, type JudgeEvaluateRequest } from "shared";
import type { PostProcessHandler, PostProcessorMessage, HandlerContext } from "../types.js";
import { planObservations, unmetPrerequisite, type ObservationScope } from "./observation-plan.js";

/** Build the evidence payload once for each scope. In particular, history is
 * also a source of tool logs — never send sibling turns to a turn evaluation. */
function evidenceByScope(turns: ConversationTurn[]) {
  type Evidence = Pick<JudgeEvaluateRequest, "snapshotUrl" | "conversationHistory" | "iteration" | "atifUrl" | "atifUrls">;
  const scopes = new Map<ObservationScope, Evidence>();
  const atifUrls: string[] = [];
  for (const turn of turns) {
    if (turn.atifUrl) atifUrls.push(turn.atifUrl);
    if (!turn.snapshotUrl || !turn.atifUrl) continue;
    scopes.set(turn.iteration, {
      snapshotUrl: turn.snapshotUrl, iteration: turn.iteration, conversationHistory: [turn],
      atifUrl: turn.atifUrl,
    });
  }
  const finalSnapshot = turns.at(-1)?.snapshotUrl;
  if (finalSnapshot && atifUrls.length === turns.length) scopes.set("run", {
    snapshotUrl: finalSnapshot, conversationHistory: turns, atifUrls,
  });
  return scopes;
}

/** Evaluate the observation DAG against per-turn or whole-run evidence. No
 * verdict (including an unevaluated child) ever gates or steers a coding run. */
export class ObservationsHandler implements PostProcessHandler {
  readonly type = "observations";
  readonly version: number;
  readonly autoBackfill: boolean;
  readonly dependsOn: readonly string[];
  private readonly judge?: Pick<JudgeClient, "evaluate">;

  constructor(judge?: Pick<JudgeClient, "evaluate">) {
    const metadata = readHandlerDocument(new URL("../../handler.observations.yaml", import.meta.url));
    if (metadata.selector !== this.type) throw new Error(`Observations handler cannot execute selector '${metadata.selector}'`);
    this.version = metadata.version;
    this.autoBackfill = metadata.autoBackfill;
    this.dependsOn = metadata.dependsOn;
    this.judge = judge ?? (process.env.JUDGE_SERVICE_URL ? new JudgeClient(process.env.JUDGE_SERVICE_URL) : undefined);
  }

  /** Fail closed on missing, foreign, or duplicate verdicts. In particular
   * an older judge must not put an expanded run ancestor onto a turn. */
  private async evaluateBatch(request: JudgeEvaluateRequest): Promise<CriterionResult[]> {
    if (!this.judge) throw new Error("Selected observations require JUDGE_SERVICE_URL on the post-processor");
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
    const doc = await ctx.collection.findOne(ctx.ownerFilter);
    if (!doc) {
      await ctx.log("info", `Claim for run ${runId} is no longer current; stopping observations`);
      return;
    }

    const observations = doc.observations ?? [];
    if (!observations.length) return;
    const turns = [...(doc.run?.turns ?? [])].sort((a, b) => a.iteration - b.iteration);
    if (!turns.length) throw new Error(`No turn evidence for selected observations on run '${runId}'`);
    const { projectId } = doc;
    if (!projectId) throw new Error(`Request '${requestId}' is missing projectId`);

    const iterations = turns.map((t) => t.iteration);
    const { waves, plan } = await planObservations(ctx.criteriaCollection, projectId, observations, iterations, message.iteration);
    const evidence = evidenceByScope(turns);
    const results = new Map<ObservationScope, Map<string, CriterionResult>>();
    // Missing evidence is a handler error, not evidence that a behavior did not occur.
    for (const node of plan.values()) {
      for (const scope of node.scopes) {
        if (!evidence.has(scope)) throw new Error(`Missing snapshot or ATIF evidence for observation '${node.id}' (${scope})`);
      }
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
        const filter = scope === "run" ? ctx.ownerFilter : { ...ctx.ownerFilter, "run.turns.iteration": scope };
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
