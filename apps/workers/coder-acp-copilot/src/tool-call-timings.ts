// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { SessionNotification } from "@agentclientprotocol/sdk";
import type { ToolCallTiming } from "shared";

/** Generic failures and tool output prose do not establish that a call timed out. */
function isTimeoutError(output: unknown): boolean {
  if (!output || typeof output !== "object" || !("error" in output)) return false;
  const error = output.error;
  return !!error && typeof error === "object" && "code" in error && error.code === "ETIMEDOUT";
}

/** One ACP prompt's lifecycle notifications; never uses HAR, log text or cross-call ordering. */
export class ToolCallTimings {
  private readonly calls = new Map<string, ToolCallTiming>();
  private readonly ambiguous = new Set<string>();

  constructor(private readonly sessionId: string) {}

  record({ sessionId, update }: SessionNotification): void {
    if (sessionId !== this.sessionId ||
        (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")) return;
    const { toolCallId: id, status } = update;
    if (!id || this.ambiguous.has(id)) return;
    const call = this.calls.get(id);
    const terminal = status === "completed" || status === "failed";
    const outcome = status === "completed" ? "completed"
      : status === "failed" ? (isTimeoutError(update.rawOutput) ? "timeout" : "error")
      : undefined;

    // Reused IDs and conflicting terminal updates cannot be joined unambiguously.
    if (call && (update.sessionUpdate === "tool_call" ||
        (call.outcome && status && (!terminal || outcome !== call.outcome)))) {
      this.ambiguous.add(id);
      this.calls.delete(id);
      return;
    }
    if (call?.outcome) return; // A duplicate terminal notification does not extend the call.

    const timing = call ?? {};
    this.calls.set(id, timing);
    if (outcome) {
      this.finish(id, timing, outcome, new Date());
    } else if (update.sessionUpdate === "tool_call") {
      timing.started_at = new Date().toISOString();
    }
  }

  /** A cancelled prompt/session deadline interrupts open calls, not calls already settled. */
  interrupt(): void {
    const end = new Date();
    for (const [id, timing] of this.calls) {
      if (timing.started_at && !timing.outcome) this.finish(id, timing, "abandoned", end);
    }
  }

  private finish(id: string, timing: ToolCallTiming, outcome: NonNullable<ToolCallTiming["outcome"]>, end: Date): void {
    if (timing.started_at) {
      const duration = end.getTime() - Date.parse(timing.started_at);
      if (duration < 0) {
        this.ambiguous.add(id);
        this.calls.delete(id);
        return;
      }
      timing.duration_ms = duration;
    }
    timing.ended_at = end.toISOString();
    timing.outcome = outcome;
    if (outcome !== "error") timing.progress_interrupted = outcome !== "completed";
  }

  /** Missing terminals retain only their announcement; missing announcements have no duration. */
  evidence(): ReadonlyMap<string, ToolCallTiming> {
    const snapshot = new Map<string, ToolCallTiming>();
    for (const [id, call] of this.calls) {
      if (call.started_at || call.ended_at) snapshot.set(id, { ...call });
    }
    return snapshot;
  }
}
