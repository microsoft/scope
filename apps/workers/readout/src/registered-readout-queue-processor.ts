// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { DequeuedMessageItem } from "@azure/storage-queue";
import { createAgentBehaviorHandlerRegistry } from "ax-taxonomy";
import {
  TaxonomyReadoutJobSchema, readExactProfileVersions, type ExperimentDocument, type LogEvent, type RequestDocument,
  type RunHistoryDocument, type VisibilityHeartbeat, type TaxonomyRevisionDocument, type TaxonomyElementRevisionDocument,
  type HandlerServiceDocument,
} from "shared";
import { ReadoutQueueProcessor } from "./readout-queue-processor.js";
import { processTaxonomyReadout } from "./taxonomy-readout.js";

/** Multiplex the registered queue; generic reports/readouts keep their existing independent consumer. */
export class RegisteredReadoutQueueProcessor extends ReadoutQueueProcessor {
  protected override async handleRequest(
    experiment: ExperimentDocument, message: DequeuedMessageItem, heartbeat: VisibilityHeartbeat,
    log: (level: LogEvent["level"], message: string, data?: Record<string, unknown>) => Promise<void>,
    payload?: Record<string, unknown>,
  ): Promise<void> {
    if (payload?.type !== "taxonomy-readout") return super.handleRequest(experiment, message, heartbeat, log, payload);
    const job = TaxonomyReadoutJobSchema.safeParse(payload);
    if (!job.success) {
      await log("warn", "Discarding malformed typed readout notice");
    } else {
      await processTaxonomyReadout({
        experiments: this.collection, store: this.experimentStore(), storage: this.blobStorage,
        profileVersions: (projectId, selections) => readExactProfileVersions(this.db, projectId, selections),
        atifHandler: async () => await this.db.collection<HandlerServiceDocument>("services").findOne({
          _id: "pp-atif", type: "post-process-handler",
        }) ?? undefined,
        taxonomy: async (projectId, pin) => {
          const revision = await this.db.collection<TaxonomyRevisionDocument>("taxonomy-revisions").findOne({
            _id: pin.taxonomyRevisionId, projectId, ref: pin.ref, contentSha256: pin.contentSha256,
          });
          if (!revision) throw new Error("Pinned taxonomy revision integrity check failed");
          const refs = revision.elements.map(element => {
            if (!("ref" in element)) throw new Error("Pinned taxonomy contains an unresolved element");
            return element.ref;
          });
          const elements = await this.db.collection<TaxonomyElementRevisionDocument>("taxonomy-element-revisions")
            .find({ projectId, ref: { $in: refs } }).toArray();
          return { revision, elements, handlers: createAgentBehaviorHandlerRegistry() };
        },
        requests: (projectId, ids) => this.db.collection<RequestDocument>("requests").find(
          { projectId, _id: { $in: ids } },
          { projection: { scenario: 1, taskPromptId: 1, profileId: 1, profileVersionId: 1, "run._id": 1, "run.status": 1,
            workerType: 1, model: 1, agentVersion: 1, reasoningEffort: 1, agentsMdPromptId: 1, personaInstructions: 1,
            mcpServers: 1, skillRevisions: 1, codebaseRevisionId: 1, resources: 1, extensions: 1, maxIterations: 1,
            "run.workerVersion": 1, "run.startedAt": 1, "run.finishedAt": 1,
            "run.attemptNumber": 1, "run.outcome": 1, "run.error": 1, "run.errorCode": 1,
            "run.tokenUsage": 1, "run.turns.atifUrl": 1, "run.turns.iteration": 1, "run.turns.gate": 1,
            "run.turns.passed": 1, "run.turns.criteriaResults": 1, "run.turns.judgmentUnavailable": 1, "run.turns.tokenUsage": 1,
            "run.handlerStatus.pp-atif": 1, "run.handlerStatus.pp-taxonomy": 1, "run.taxonomyTarget": 1,
            "run.taxonomyEvaluation": 1, "run.taxonomyNotEvaluable": 1, "run.taxonomyAssessmentHistory": 1 }, limit: ids.length },
        ).toArray(),
        history: (projectId, pairs) => this.db.collection<RunHistoryDocument>("runs").find(
          { projectId, $or: pairs.map(({ requestId, runId }) => ({ _id: runId, requestId })) },
          { projection: { requestId: 1, status: 1, tokenUsage: 1, startedAt: 1, finishedAt: 1, workerVersion: 1,
            attemptNumber: 1, outcome: 1, error: 1, errorCode: 1,
            "turns.atifUrl": 1, "turns.iteration": 1,
            "turns.gate": 1, "turns.passed": 1, "turns.criteriaResults": 1, "turns.judgmentUnavailable": 1, "turns.tokenUsage": 1,
            "handlerStatus.pp-atif": 1, "handlerStatus.pp-taxonomy": 1, taxonomyTarget: 1,
            taxonomyEvaluation: 1, taxonomyNotEvaluable: 1, taxonomyAssessmentHistory: 1 }, limit: pairs.length },
        ).toArray(),
      }, job.data);
    }
    // Unknown storage outcomes throw into the base's durable defer path.
    await this.safeDeleteMessage(message.messageId, heartbeat.stop());
  }
}
