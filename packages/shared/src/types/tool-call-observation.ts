// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";

/** Public identifiers that can survive the output projection; arbitrary strings may contain secrets. */
export const toolOutputErrorCodeSchema = z.union([
  z.enum(["EACCES", "ECANCELED", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "EIO",
    "ENETUNREACH", "ENOENT", "EPIPE", "ETIMEDOUT"]),
  z.int().min(-32768).max(-32000),
]);

/** Facts a worker may supply for one exact tool invocation. No field identifies or selects a protocol. */
export const toolCallObservationSchema = z.strictObject({
  started_at: z.iso.datetime({ offset: true }).optional(),
  ended_at: z.iso.datetime({ offset: true }).optional(),
  duration_ms: z.number().nonnegative().optional(),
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

export type ToolCallObservation = z.infer<typeof toolCallObservationSchema>;
