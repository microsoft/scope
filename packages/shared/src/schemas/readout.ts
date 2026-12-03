// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";

export const EXPERIMENT_READOUT_SCHEMA_ID = "scope.experiment-readout";
export const EXPERIMENT_READOUT_SCHEMA_VERSION = "1.0";

const count = z.number().int().nonnegative();

/** Exact counters over the entire attempt, including turns outside the model sample. */
const runCounts = z.object({
  turns: count,
  passedTurns: count,
  criteriaPassed: count,
  criteriaFailed: count,
  criteriaSkipped: count,
  recordedTrajectories: count,
});

/** Source coverage for the bounded synthesis, not an estimate of vector membership. */
const sampling = z.object({
  sampledRuns: count,
  sampledTurns: count,
  sampledTrajectories: count,
  oversizedTrajectories: count,
  truncated: z.boolean(),
});

export const readoutEvidenceSchema = z.object({
  experimentExecutionId: z.string().min(1),
  requestId: z.string().min(1),
  runId: z.string().min(1),
  iteration: z.number().int().min(0).optional(),
  criterionId: z.string().min(1).optional(),
  excerpt: z.string().min(1),
});

export const readoutRunSchema = z.object({
  requestId: z.string().min(1),
  runId: z.string().min(1),
  task: z.string(),
  workerType: z.string().min(1),
  model: z.string().optional(),
  profileId: z.string().optional(),
  profileVersionId: z.string().optional(),
  status: z.string(),
  outcome: z.string().optional(),
  counts: runCounts.optional(),
  /** Absent on legacy artifacts. False means this member contributed counts, not narrative evidence. */
  evidenceSampled: z.boolean().optional(),
  trajectoryHighlights: z.array(z.string().min(1)),
});

export const readoutFindingSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  severity: z.enum(["critical", "high", "medium", "low", "info"]),
  evidence: z.array(readoutEvidenceSchema).min(1),
});

export const readoutActionSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  priority: z.enum(["critical", "high", "medium", "low"]),
  description: z.string().min(1),
  relatedFindingIds: z.array(z.string().min(1)),
});

export const experimentReadoutSchema = z.object({
  meta: z.object({
    schemaId: z.literal(EXPERIMENT_READOUT_SCHEMA_ID),
    schemaVersion: z.literal(EXPERIMENT_READOUT_SCHEMA_VERSION),
    generatedAt: z.string().datetime({ offset: true }),
    experimentId: z.string().min(1),
    experimentExecutionId: z.string().min(1),
  }),
  summary: z.object({
    title: z.string().min(1),
    executiveSummary: z.string().min(1),
    totalRuns: z.number().int().min(1),
    succeededRuns: z.number().int().min(0),
    failedRuns: z.number().int().min(0),
    finishedRuns: count.optional(),
    counts: runCounts.optional(),
    sampling: sampling.optional(),
  }),
  profiles: z.array(z.object({
    profileId: z.string().optional(),
    requestIds: z.array(z.string().min(1)).min(1),
    summary: z.string().min(1),
    rollup: z.object({ totalRuns: count, succeededRuns: count, failedRuns: count, finishedRuns: count }).optional(),
  })),
  runs: z.array(readoutRunSchema).min(1),
  findings: z.array(readoutFindingSchema),
  actions: z.array(readoutActionSchema),
});

export type ExperimentReadout = z.infer<typeof experimentReadoutSchema>;
export type ReadoutRun = z.infer<typeof readoutRunSchema>;
export type ReadoutCounts = z.infer<typeof runCounts>;
export type ReadoutSampling = z.infer<typeof sampling>;
