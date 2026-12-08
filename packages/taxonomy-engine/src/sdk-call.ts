// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { CopilotSession, SessionEvent } from "@github/copilot-sdk";

/** Minimal SDK session surface required for one guarded completion. */
type Session = Pick<CopilotSession, "on" | "sendAndWait" | "abort" | "disconnect" | "sessionId">;

/** Analysis permits tool continuations, not chargeable retries; assessments keep one call. */
export interface SdkAnalysisBudget {
  maxModelAttempts: number;
  maxTokens: number;
  /** Analysis-only runtime hook failure, carrying a payload-free Error reason. */
  runtimeFailure?: AbortSignal;
}

/**
 * Submits once and always attempts session cleanup.
 * Cancellation and cleanup failures are reported alongside inference errors.
 *
 * @param session - Isolated SDK session with no ambient configuration.
 * @param prompt - Model-visible user prompt text.
 * @param deleteSession - Removes persisted SDK session data after disconnect.
 * @param signal - Optional caller cancellation signal.
 * @param timeoutMs - Request deadline in milliseconds; defaults to 120000.
 * @param analysisBudget - Analysis-only continuation limits and runtime failure notification.
 * @returns Assistant text and SDK usage when exposed.
 */
export async function executeSdkCall(
  session: Session,
  prompt: string,
  deleteSession: () => Promise<void>,
  signal?: AbortSignal,
  timeoutMs = 120_000,
  analysisBudget?: SdkAnalysisBudget,
): Promise<{ content: string; usage?: Record<string, unknown>; usages?: Record<string, unknown>[]; modelAttempts?: number }> {
  const usages: Record<string, unknown>[] = [];
  const eventCounts: Record<string, number> = {};
  let attempts = 0;
  let turns = 0;
  let terminalFailure: Error | undefined;
  let primaryError: unknown;
  let output: { content: string; usage?: Record<string, unknown>; usages?: Record<string, unknown>[]; modelAttempts?: number } | undefined;
  const cleanupErrors: unknown[] = [];
  const pendingAborts: Promise<void>[] = [];
  let interrupt: (error: Error) => void = () => {};
  let abortRequested = false;

  // Abort once, and wait for it during cleanup without hiding its failure.
  const abortSession = () => {
    if (abortRequested) return;
    abortRequested = true;
    pendingAborts.push(session.abort().catch(error => {
      cleanupErrors.push(error);
    }));
  };

  const unsubscribe = session.on((event: SessionEvent) => {
    // Counts describe the lifecycle without retaining messages, arguments or tool results.
    if (analysisBudget) eventCounts[event.type] = (eventCounts[event.type] ?? 0) + 1;
    if (analysisBudget && event.type === "tool.execution_complete" && event.data.success === false) {
      interrupt(new Error("Analysis SDK evidence tool execution failed; generation stopped without retry"));
    }
    if (analysisBudget && event.type === "assistant.turn_start") {
      if (++turns > analysisBudget.maxModelAttempts) {
        interrupt(new Error("Analysis model continuation budget exhausted"));
      }
    }
    // Usage and failure events enforce the one-model-attempt contract.
    if (event.type === "assistant.usage") {
      attempts++;
      const usage = event.data;
      usages.push({
        model: usage.model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        reasoningTokens: usage.reasoningTokens,
        cost: usage.cost,
        duration: usage.duration,
      });
      if (analysisBudget && (attempts > analysisBudget.maxModelAttempts ||
        usages.reduce((total, item) => total + (typeof item.inputTokens === "number" ? item.inputTokens : 0) +
          (typeof item.outputTokens === "number" ? item.outputTokens : 0), 0) > analysisBudget.maxTokens)) {
        interrupt(new Error("Analysis model attempt/token budget exhausted"));
      }
    }

    if (event.type === "model.call_failure") {
      attempts++;
      if (analysisBudget) {
        // Raw provider errorMessage is restricted telemetry, not a report/log field.
        interrupt(new Error(`Analysis model call failed (source=${event.data.source}; status=${event.data.statusCode ?? "unknown"}); ambiguous chargeable calls are not retried`));
      } else {
        abortSession();
      }
    }
  });

  let removeAbortListener: () => void = () => { };
  let removeRuntimeListener: () => void = () => { };
  let stopReason: Error | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // Resolve rather than reject so the timeout/cancellation race is safely observed.
  const stopped = new Promise<Error>(resolve => {
    interrupt = error => {
      if (terminalFailure || stopReason) return;
      terminalFailure = error;
      // Settle the failure before abort() can synchronously produce session.idle.
      resolve(error);
      abortSession();
    };
    const onAbort = () => {
      if (terminalFailure || stopReason) return;
      stopReason = new Error("Copilot SDK request cancelled");
      resolve(stopReason);
      abortSession();
    };
    const onRuntimeFailure = () => interrupt(
      analysisBudget?.runtimeFailure?.reason instanceof Error
        ? analysisBudget.runtimeFailure.reason
        : new Error("Analysis SDK runtime hook failed"),
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    removeAbortListener = () => signal?.removeEventListener("abort", onAbort);
    analysisBudget?.runtimeFailure?.addEventListener("abort", onRuntimeFailure, { once: true });
    removeRuntimeListener = () => analysisBudget?.runtimeFailure?.removeEventListener("abort", onRuntimeFailure);
    timer = setTimeout(
      () => {
        if (terminalFailure || stopReason) return;
        stopReason = new Error(`Copilot SDK request timed out after ${timeoutMs}ms`);
        resolve(stopReason);
        abortSession();
      },
      timeoutMs
    );
  });

  try {
    if (signal?.aborted) {
      throw new Error("Copilot SDK request cancelled before submission");
    }
    if (analysisBudget?.runtimeFailure?.aborted) {
      interrupt(analysisBudget.runtimeFailure.reason instanceof Error
        ? analysisBudget.runtimeFailure.reason
        : new Error("Analysis SDK runtime hook failed"));
      throw terminalFailure;
    }

    // Cancellation and timeout explicitly abort the server-side session.
    const response = await Promise.race([
      session.sendAndWait({ prompt }, timeoutMs),
      stopped.then(error => {
        throw error;
      }),
    ]);
    // An abort-induced idle may win sendAndWait's race; never mask its initiating failure.
    if (terminalFailure) throw terminalFailure;
    if (stopReason) throw stopReason;
    if (!response?.data.content) {
      const state = response === undefined ? "missing message"
        : response.data.toolRequests?.length ? "tool-only message" : "empty message";
      throw new Error(`Copilot SDK returned no assistant content${analysisBudget
        ? ` (${state}; lifecycle=${JSON.stringify(eventCounts)})` : ""}`);
    }
    if (analysisBudget && response.data.toolRequests?.length) {
      throw new Error("Analysis SDK became idle with unfinished tool requests; no final synthesis");
    }
    if (!analysisBudget && attempts > 1) {
      throw new Error("SDK emitted more than one model attempt; single-call contract violated");
    }

    output = analysisBudget
      ? { content: response.data.content, usages, modelAttempts: Math.max(1, turns, attempts) }
      : { content: response.data.content, usage: usages[0] };
  } catch (error) {
    primaryError = terminalFailure ?? stopReason ?? error;
    abortSession();
  } finally {
    // Both cleanup paths run independently, even after the primary failure.
    clearTimeout(timer);
    removeAbortListener();
    removeRuntimeListener();
    await Promise.all(pendingAborts);
    unsubscribe();

    for (const cleanup of [() => session.disconnect(), deleteSession]) {
      try {
        await cleanup();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
  }

  if (primaryError && !cleanupErrors.length) {
    throw primaryError;
  }
  if (primaryError || cleanupErrors.length) {
    throw new AggregateError([...(primaryError ? [primaryError] : []), ...cleanupErrors], "Copilot SDK invocation/cleanup failed");
  }
  if (!output) {
    throw new Error("Copilot SDK returned no result");
  }

  return output;
}
