// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import type { ExperimentExecution } from "./types.js";

const id = z.string().min(1).max(200);
export const TaxonomyReadoutJobSchema = z.object({
  type: z.literal("taxonomy-readout"),
  projectId: id,
  experimentId: id,
  experimentExecutionId: id,
  taxonomyRevisionId: id,
  vectorFingerprint: id,
  claimToken: id,
}).strict();
export type TaxonomyReadoutJob = z.infer<typeof TaxonomyReadoutJobSchema>;

/** Every claim, renewal, completion and failure competes with lifecycle/rollover and retry. */
export function taxonomyExecutionFilter(job: TaxonomyReadoutJob) {
  return {
    _id: job.experimentId,
    projectId: job.projectId,
    finalizedAt: { $exists: true },
    deletedAt: { $exists: false },
    "lifecycle.phase": { $nin: ["deleting", "deleted", "restoring"] },
    "execution.experimentExecutionId": job.experimentExecutionId,
    "execution.taxonomy.taxonomyRevisionId": job.taxonomyRevisionId,
    "execution.vectorFingerprint": job.vectorFingerprint,
    "execution.frozenAt": { $exists: false },
    "execution.rollover": { $exists: false },
  };
}

/** The durable intent remains eligible after a lost queue notice or an expired worker lease. */
export function pendingTaxonomyReadout(
  experiment: {
    _id: string;
    projectId: string;
    execution?: Pick<ExperimentExecution, "experimentExecutionId" | "taxonomyReadout" | "frozenAt"> & {
      rollover?: Pick<NonNullable<ExperimentExecution["rollover"]>, "claimedAt">;
    };
  },
  now = new Date(),
): TaxonomyReadoutJob | undefined {
  const execution = experiment.execution;
  const ref = execution?.taxonomyReadout;
  if (!execution || execution.frozenAt || execution.rollover || ref?.status !== "processing" ||
      !ref.claimToken || !ref.vectorFingerprint || ref.experimentExecutionId !== execution.experimentExecutionId ||
      (ref.leaseExpiresAt && ref.leaseExpiresAt > now)) return;
  return { type: "taxonomy-readout", projectId: experiment.projectId, experimentId: experiment._id,
    experimentExecutionId: ref.experimentExecutionId, taxonomyRevisionId: ref.taxonomyRevisionId,
    vectorFingerprint: ref.vectorFingerprint, claimToken: ref.claimToken };
}
