// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { toolOutputErrorCodeSchema, type ToolCallObservation } from "../types/tool-call-observation.js";

/** Wire fields used by the ACP adapter; neither the artifact nor its consumers depend on these names. */
interface AcpUpdate {
  sessionUpdate: string;
  toolCallId?: string;
  status?: "pending" | "in_progress" | "completed" | "failed" | null;
  rawOutput?: unknown;
}

/** ACP rawOutput is arbitrary tool data. Read one literal path; do not walk, stringify or log it. */
function projectRawOutput(output: unknown): Pick<NonNullable<ToolCallObservation["raw_output"]>, "kind" | "error"> {
  if (output === null) return { kind: "null" };
  if (Array.isArray(output)) return { kind: "array" };
  if (typeof output === "object") {
    if (Object.hasOwn(output, "error") && "error" in output) {
      const error = output.error;
      if (error && typeof error === "object" && !Array.isArray(error) && Object.hasOwn(error, "code") && "code" in error) {
        const value = error.code;
        if (typeof value === "number" || (typeof value === "string" && value.length <= 16)) {
          const code = toolOutputErrorCodeSchema.safeParse(value);
          if (code.success) return { kind: "object", error: { code: code.data } };
        }
      }
    }
    return { kind: "object" };
  }
  if (typeof output === "number") return { kind: "number" };
  if (typeof output === "boolean") return { kind: "boolean" };
  return { kind: "string" }; // All wire values are JSON.
}

/** One ACP prompt's lifecycle notifications; never uses HAR, log text or cross-call ordering. */
export class AcpToolCallTimings {
  private readonly calls = new Map<string, ToolCallObservation>();
  private readonly ambiguous = new Set<string>();

  constructor(private readonly sessionId: string) {}

  /** An ambiguous lifecycle is not a HAR-only call. */
  hasObserved(id: string): boolean {
    return this.calls.has(id) || this.ambiguous.has(id);
  }

  record<T extends AcpUpdate>({ sessionId, update }: { sessionId: string; update: T }): void {
    if (sessionId !== this.sessionId ||
        (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")) return;
    const id = update.toolCallId;
    const status = update.status === "in_progress" ? "running" : update.status;
    if (!id || this.ambiguous.has(id)) return;
    const previous = this.calls.get(id);
    const terminal = status === "completed" || status === "failed";
    const now = new Date();
    const lastStatusAt = previous?.reported_status?.observed_at ?? previous?.announced_at;

    // Reused IDs and conflicting terminal updates cannot be joined unambiguously.
    if (previous && (update.sessionUpdate === "tool_call" ||
        (previous.ended_at && status && status !== previous.reported_status?.value) ||
        (previous.started_at && status === "pending") ||
        (lastStatusAt && now.getTime() < Date.parse(lastStatusAt)))) {
      this.ambiguous.add(id);
      this.calls.delete(id);
      return;
    }
    const timing = previous ?? {};
    const observed_at = now.toISOString();
    if (update.sessionUpdate === "tool_call") timing.announced_at = observed_at;
    if (update.rawOutput !== undefined) {
      timing.raw_output = {
        phase: update.sessionUpdate === "tool_call" ? "announcement" : "update",
        observed_at, ...projectRawOutput(update.rawOutput),
      };
    }
    if (!timing.ended_at) {
      if (status) timing.reported_status = { value: status, observed_at };
      if (terminal) {
        timing.ended_at = observed_at;
        if (timing.started_at) timing.duration_ms = now.getTime() - Date.parse(timing.started_at);
      } else if (status === "running" && !timing.started_at) {
        // A pending announcement can still be streaming arguments or waiting for approval.
        timing.started_at = observed_at;
      }
    }
    this.calls.set(id, timing);
  }

  /** Record prompt context for open calls; it is not a terminal notification for any of them. */
  recordPromptBoundary(boundary: Pick<NonNullable<ToolCallObservation["open_at_boundary"]>, "scope" | "reason">): void {
    const observed_at = new Date().toISOString();
    for (const timing of this.calls.values()) {
      if ((timing.announced_at || timing.started_at) && !timing.ended_at) timing.open_at_boundary = { ...boundary, observed_at };
    }
  }

  /** Snapshot only the notifications actually seen; a duration requires both running and terminal observations. */
  evidence(): ReadonlyMap<string, ToolCallObservation> {
    const snapshot = new Map<string, ToolCallObservation>();
    for (const [id, call] of this.calls) {
      snapshot.set(id, structuredClone(call));
    }
    return snapshot;
  }
}
