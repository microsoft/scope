// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { DequeuedMessageItem } from "@azure/storage-queue";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BaseQueueProcessor, BlobStorage, dependencyClaimFilter, handlerEligibility, isDependencyClaims, PROCESSING_LEASE_MS, schedulerControlHeaders, startClaimRenewal, type BaseQueueProcessorConfig, type LogEvent, type VisibilityHeartbeat } from "shared";
import type { RequestDocument } from "shared";
import { trackMetric, trackEvent } from "telemetry";
import type { PostProcessHandler, PostProcessorMessage, HandlerContext } from "./types.js";
import { AssessmentHistoryCapacityError, publicationIdentity, publishAssessment } from "./assessment-publication.js";

export interface PostProcessorConfig extends BaseQueueProcessorConfig {
  apiBaseUrl?: string;
}

/**
 * Post-processor worker: extensible queue processor with handler registry.
 * Dispatched by the PostProcessorDispatcher in the scheduler when runs
 * complete and need post-processing (or re-processing after version bump).
 */
export class PostProcessor extends BaseQueueProcessor<RequestDocument> {
  protected override readonly deferOnProcessingError = true;
  private handlers = new Map<string, PostProcessHandler>();
  private blobStorage: BlobStorage;
  private apiBaseUrl?: string;
  private static coldStartTracked = false;

  constructor(config: PostProcessorConfig) {
    super(config, "post-processor");
    this.apiBaseUrl = config.apiBaseUrl;
    this.blobStorage = new BlobStorage({
      storageAccountName: config.storageAccountName,
      storageConnectionString: config.storageConnectionString,
    });
  }

  registerHandler(handler: PostProcessHandler): void {
    this.handlers.set(handler.type, handler);
    console.log(`[post-processor] Registered handler: ${handler.type}`);
  }

  private isPostProcessorMessage(payload: unknown): payload is PostProcessorMessage {
    if (!payload || typeof payload !== "object") return false;
    const msg = payload as Record<string, unknown>;
    return typeof msg.type === "string" && typeof msg.requestId === "string" && typeof msg.runId === "string"
      && (msg.dispatchId === undefined || typeof msg.dispatchId === "string")
      && (msg.handlerVersion === undefined || (typeof msg.handlerVersion === "number" && Number.isSafeInteger(msg.handlerVersion) && msg.handlerVersion > 0))
      && (msg.dependencyClaims === undefined || (typeof msg.dispatchId === "string" && isDependencyClaims(msg.dependencyClaims)));
  }

  protected async handleRequest(
    doc: RequestDocument,
    message: DequeuedMessageItem,
    heartbeat: VisibilityHeartbeat,
    log: (level: LogEvent["level"], msg: string, data?: Record<string, unknown>) => Promise<void>,
    payload?: Record<string, unknown>,
  ): Promise<void> {
    const processStart = Date.now();

    if (!PostProcessor.coldStartTracked) {
      PostProcessor.coldStartTracked = true;
      trackMetric({
        name: "post_processor.cold_start_ms",
        value: process.uptime() * 1000,
        properties: { service: "post-processor" },
      });
    }

    if (!this.isPostProcessorMessage(payload)) {
      await log("warn", "Invalid post-processing delivery, discarding");
      await this.safeDeleteMessage(message.messageId, heartbeat.stop());
      return;
    }

    const msg: PostProcessorMessage = payload;

    const handler = this.handlers.get(msg.type);
    if (!handler) {
      await log("warn", `No handler registered for type '${msg.type}', discarding`);
      await this.safeDeleteMessage(message.messageId, heartbeat.stop());
      return;
    }

    if (doc.run?._id !== msg.runId) {
      await log("info", "Stale post-processing message discarded (runId mismatch)", {
        messageRunId: msg.runId,
        currentRunId: doc.run?._id,
      });
      await this.safeDeleteMessage(message.messageId, heartbeat.stop());
      return;
    }

    // During a rolling upgrade the old image must leave the delivery for a
    // worker capable of stamping the version the scheduler actually requested.
    if (msg.handlerVersion !== undefined && msg.handlerVersion > handler.version) {
      await this.safeDeferMessage(message.messageId, heartbeat.stop(), 30);
      return;
    }

    const handlerId = `pp-${msg.type}`;
    const claimId = randomUUID();
    const path = `run.handlerStatus.${handlerId}`;
    const taxonomy = handlerId === "pp-taxonomy";
    const target = doc.run?.taxonomyTarget;
    if (taxonomy && (!target || target.experimentId !== doc.experimentId || !isDeepStrictEqual(msg.taxonomyTarget, target) ||
        !msg.dependencyClaims || !Object.hasOwn(msg.dependencyClaims, "pp-atif"))) {
      // Old unbound deliveries and messages from another owner of this same run/pin
      // cannot claim or publish. Withdraw only this message's own queued marker.
      if (msg.dispatchId) await this.collection.updateOne({
        _id: doc._id, "run._id": msg.runId, [`${path}.status`]: "queued", [`${path}.dispatchId`]: msg.dispatchId,
      }, { $unset: { [path]: "" } });
      await this.safeDeleteMessage(message.messageId, heartbeat.stop());
      return;
    }
    const attempt = { _id: doc._id, "run._id": msg.runId,
      ...(taxonomy && { experimentId: doc.experimentId, "run.taxonomyTarget": target, deletedAt: { $exists: false } }),
    };
    const dependencies = dependencyClaimFilter(msg.dependencyClaims);
    const ownerFilter = {
      ...attempt, ...dependencies,
      [`${path}.status`]: "processing", [`${path}.claimId`]: claimId,
    };

    // This is the authoritative claim. A queued message alone does not mean the
    // handler still needs work: the scheduler may have enqueued optimistically,
    // another worker may already be processing it, or a fresher backfill may
    // have completed it. Only the worker can safely decide that by atomically
    // transitioning the specific run attempt into "processing".
    const claim = await this.collection.findOneAndUpdate(
      { ...handlerEligibility(handlerId, handler, "claim"), ...attempt, ...dependencies,
        "run.status": "done", deletedAt: { $exists: false } },
      {
        $set: {
          ...(!taxonomy && { "run.postProcessorStatus": "processing" }),
          [`run.handlerStatus.${handlerId}.status`]: "processing",
          [`${path}.claimId`]: claimId,
          [`${path}.targetVersion`]: handler.version,
          ...(taxonomy && target && { [`${path}.taxonomyExecutionId`]: target.experimentExecutionId }),
          [`${path}.leaseExpiresAt`]: new Date(Date.now() + PROCESSING_LEASE_MS),
          [`run.handlerStatus.${handlerId}.updatedAt`]: new Date(),
        },
        $unset: {
          [`run.handlerStatus.${handlerId}.error`]: "",
        },
      },
      { returnDocument: "after" },
    );

    if (!claim) {
      if (msg.dependencyClaims && !await this.collection.findOne({ ...attempt, ...dependencies }, { projection: { _id: 1 } })) {
        // A parent advanced between send and pickup. Never withdraw a newer
        // delivery's marker. Its own notification (or polling) will wake work.
        await this.collection.updateOne({ ...attempt, [`${path}.status`]: "queued", [`${path}.dispatchId`]: msg.dispatchId },
          { $unset: { [path]: "" } });
        await this.safeDeleteMessage(message.messageId, heartbeat.stop());
        return;
      }
      // Re-read after the CAS miss: the dequeue snapshot can predate a peer's
      // claim. Its duplicate may be the last durable delivery if that peer dies.
      if (await this.collection.findOne({
        _id: doc._id, "run._id": msg.runId, [`${path}.status`]: { $in: ["queued", "processing"] },
      }, { projection: { _id: 1 } })) {
        await this.safeDeferMessage(message.messageId, heartbeat.stop(), PROCESSING_LEASE_MS / 1000);
        return;
      }
      await this.safeDeleteMessage(message.messageId, heartbeat.stop());
      return;
    }

    // An in-flight renewal is also fenced: a delayed tick cannot extend a
    // successor's lease or resurrect a completed generation.
    const stopRenewing = startClaimRenewal(`${handlerId}/${claimId}`, expiresAt =>
      this.collection.updateOne(ownerFilter, { $max: { [`${path}.leaseExpiresAt`]: expiresAt } }));
    try {
      await log("info", `Running handler: ${msg.type}`);
      trackEvent({
        name: "post_processor.processing_started",
        properties: { handlerType: msg.type, requestId: doc._id },
      });

      const ctx: HandlerContext = {
        blobStorage: this.blobStorage,
        db: this.db,
        collection: this.collection,
        ownerFilter,
        claimId,
        log,
      };

      await handler.process(msg, ctx);

      // Stamp version and status on success (legacy fields + new handlerStatus)
      // Taxonome published status with its immutable history entry under ownerFilter.
      const successResult = taxonomy ? { matchedCount: 1 } : await this.collection.updateOne(
        ownerFilter,
        {
          $set: {
            ...(!taxonomy && { "run.postProcessorVersion": handler.version, "run.postProcessorStatus": "done" }),
            [`run.handlerStatus.${handlerId}.status`]: "done",
            [`run.handlerStatus.${handlerId}.version`]: handler.version,
            [`run.handlerStatus.${handlerId}.updatedAt`]: new Date(),
          },
          $unset: { [`${path}.leaseExpiresAt`]: "" },
        },
      );

      if ((successResult.matchedCount ?? 0) === 0) {
        await log("warn", `Handler '${msg.type}' completed after state changed; skipping terminal write`, {
          handlerId,
          runId: msg.runId,
        });
        await this.safeDeleteMessage(message.messageId, heartbeat.stop());
        return;
      }

      await log("info", `Post-processing complete (v${handler.version})`);
      trackMetric({
        name: "post_processor.processing_duration_ms",
        value: Date.now() - processStart,
        properties: { service: "post-processor", handlerType: msg.type },
      });
      trackEvent({
        name: "post_processor.processing_completed",
        properties: { handlerType: msg.type, requestId: doc._id },
      });

      // Notify the scheduler that this handler is done (best-effort)
      await this.notifyHandlerComplete(doc._id, msg.runId, handlerId, "done", claimId);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await log("error", `Handler '${msg.type}' failed: ${errMsg}`);

      if (taxonomy && !(err instanceof AssessmentHistoryCapacityError)) {
        const owned = await this.collection.findOne(ownerFilter);
        if (owned?.run?.taxonomyTarget) {
          try {
            await publishAssessment({ collection: this.collection, ownerFilter }, owned, {
              ...publicationIdentity(owned, msg, handler.version), assessedAt: new Date(), outcome: "failed", reason: errMsg.slice(0, 2048),
            }, handler.version);
            await this.notifyHandlerComplete(doc._id, msg.runId, handlerId, "failed", claimId);
            await this.safeDeleteMessage(message.messageId, heartbeat.stop());
            return;
          } catch (publicationError) {
            // A size-limit failure must leave the previous result and history unchanged.
            if (!(publicationError instanceof AssessmentHistoryCapacityError)) throw publicationError;
            await log("error", publicationError.message);
          }
        }
      }

      // Mark as failed so scheduler doesn't immediately re-dispatch
      const failureResult = await this.collection.updateOne(
        ownerFilter,
        {
          $set: {
            ...(!taxonomy && { "run.postProcessorStatus": "failed" }),
            [`run.handlerStatus.${handlerId}.status`]: "failed",
            [`run.handlerStatus.${handlerId}.version`]: handler.version,
            [`run.handlerStatus.${handlerId}.updatedAt`]: new Date(),
            [`run.handlerStatus.${handlerId}.error`]: errMsg,
          },
          $unset: { [`${path}.leaseExpiresAt`]: "" },
        },
      );

      if ((failureResult.matchedCount ?? 0) > 0) {
        // Notify scheduler of failure (best-effort — don't dispatch downstream)
        await this.notifyHandlerComplete(doc._id, msg.runId, handlerId, "failed", claimId);
      }

      // Failure is terminal for this version. A storage exception before it
      // became durable instead escapes to the base class's recovery deferral.
    } finally {
      stopRenewing();
    }

    // Delete queue message on success
    const popReceipt = heartbeat.stop();
    await this.safeDeleteMessage(message.messageId, popReceipt);
  }

  /**
   * Notify the scheduler that a handler completed (or failed).
   * Best-effort — the scheduler's poll safety net will catch up if this fails.
   */
  private async notifyHandlerComplete(
    requestId: string,
    runId: string,
    handlerId: string,
    status: "done" | "failed",
    claimId: string,
  ): Promise<void> {
    const schedulerUrl = process.env.SCHEDULER_URL;
    if (!schedulerUrl) return;

    try {
      const response = await fetch(`${schedulerUrl}/notify/handler-complete`, {
        method: "POST",
        headers: schedulerControlHeaders(),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ requestId, runId, handlerId, status, claimId }),
      });
      if (response.ok) {
        console.log(`[post-processor] Notified scheduler: ${handlerId} ${status} for ${requestId}`);
      } else {
        console.warn(`[post-processor] Scheduler notify failed: ${response.status}`);
      }
    } catch (err) {
      console.warn(`[post-processor] Scheduler notify error for ${handlerId}/${requestId}:`, err);
    }
  }
}
