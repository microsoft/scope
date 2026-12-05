// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";

/** Public identifiers that can survive the output projection; arbitrary strings may contain secrets. */
export const toolOutputErrorCodeSchema = z.union([
  z.enum(["EACCES", "ECANCELED", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "EIO",
    "ENETUNREACH", "ENOENT", "EPIPE", "ETIMEDOUT"]),
  z.int().min(-32768).max(-32000),
]);

/** Optional lifecycle facts. No field identifies or selects a worker or wire protocol. */
export const toolCallLifecycleSchema = z.strictObject({
  announced_at: z.iso.datetime({ offset: true }).optional(),
  /** Reserved agent bookkeeping, positively identified by the producing adapter. */
  tool_role: z.literal("agent_internal").optional(),
  reported_status: z.strictObject({
    value: z.enum(["pending", "running", "completed", "failed"]),
    observed_at: z.iso.datetime({ offset: true }),
  }).optional(),
  raw_output: z.strictObject({
    phase: z.enum(["announcement", "update"]).optional(),
    observed_at: z.iso.datetime({ offset: true }),
    kind: z.enum(["null", "boolean", "number", "string", "array", "object"]),
    error: z.strictObject({ code: toolOutputErrorCodeSchema }).optional(),
  }).optional(),
  open_at_boundary: z.strictObject({
    scope: z.enum(["turn", "session"]),
    reason: z.enum(["cancelled", "deadline"]),
    observed_at: z.iso.datetime({ offset: true }),
  }).optional(),
});

// The existing ATIF start/end contract requires seconds; some Zod versions also accept HH:mm.
const timestamp = z.iso.datetime({ offset: true }).regex(/T\d{2}:\d{2}:\d{2}/);

/** The exact per-call evidence a worker may write to the iteration's tool-call sidecar. */
export const toolCallObservationSchema = toolCallLifecycleSchema.extend({
  started_at: timestamp.optional(),
  ended_at: timestamp.optional(),
  duration_ms: z.number().nonnegative().optional(),
});

export type ToolCallObservation = z.infer<typeof toolCallObservationSchema>;
