// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { defineTool } from "@github/copilot-sdk";
import type { JudgeEvaluateRequest } from "shared";

/** A position is local to this capture. ATIF step/call IDs may restart in the next one. */
interface EvidenceEntry {
  label: string;
  detail: unknown;
}

export interface ObservationEvidence {
  /** One-based iteration, or the whole run across the supplied captures. */
  scope: "run" | number;
  captures: EvidenceEntry[][];
}

export class ObservationRequestError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Expose the ATIF tool catalog and actual agent steps, not system prompts,
 * user messages, or copied context from before the captured work. Keep calls
 * together with their results; no synthetic cross-capture call IDs or files. */
export function parseObservationCapture(value: unknown): EvidenceEntry[] {
  if (!isRecord(value) || !Array.isArray(value.steps)) throw new Error("Expected an ATIF document with a steps array");
  const entries: EvidenceEntry[] = [];
  if (isRecord(value.agent) && Array.isArray(value.agent.tool_definitions)) {
    for (const definition of value.agent.tool_definitions) {
      if (isRecord(definition) && isRecord(definition.function) && typeof definition.function.name === "string") {
        entries.push({ label: `Available tool: ${definition.function.name}`, detail: definition.function });
      }
    }
  }

  for (const step of value.steps) {
    if (!isRecord(step) || !["system", "user", "agent"].includes(String(step.source))) {
      throw new Error("Invalid ATIF step source");
    }
    if (step.source !== "agent" || step.is_copied_context === true) continue;
    const { step_id, message, tool_calls, observation, timestamp, model_name } = step;
    const calls: unknown = tool_calls ?? [];
    if (!Array.isArray(calls) || !calls.every(isRecord) || calls.some((call) => typeof call.function_name !== "string")) {
      throw new Error("Invalid ATIF tool calls");
    }
    // Let the judge locate a command without fetching every shell step in a
    // long trajectory; full arguments and output stay available on demand.
    const summary = calls.map((call) => {
      const args = isRecord(call.arguments) ? call.arguments : {};
      const target = args.command ?? args.path;
      return typeof target === "string" ? `${call.function_name}: ${target.slice(0, 100)}` : call.function_name;
    }).join(", ");
    entries.push({
      label: `Agent step ${step_id ?? "?"}: ${summary || "message"}`,
      detail: { step_id, timestamp, model_name, message, tool_calls, observation },
    });
  }
  return entries;
}

/** Validate scope before any storage access. No legacy history is ever used
 * to infer additional ATIF URLs. Missing evidence is not a negative verdict. */
export function observationSources(request: JudgeEvaluateRequest): string[] | undefined {
  const { purpose, projectId, iteration, passedObservationParents, atifUrl, atifUrls } = request;
  if (purpose === undefined) {
    if ([passedObservationParents, atifUrl, atifUrls].some((value) => value !== undefined)) {
      throw new ObservationRequestError("Observation inputs require purpose: observation");
    }
    return undefined;
  }
  if (purpose !== "observation" || typeof projectId !== "string" || !projectId.trim()) {
    throw new ObservationRequestError("Expected a project-scoped observation request");
  }
  if (passedObservationParents !== undefined && (!Array.isArray(passedObservationParents) ||
      !passedObservationParents.every((id) => typeof id === "string" && id.trim()))) {
    throw new ObservationRequestError("passedObservationParents must contain criterion IDs");
  }
  if (new Set(request.criteria).size !== request.criteria.length) {
    throw new ObservationRequestError("Observation batch contains duplicate criteria");
  }
  const isUrl = (url: unknown): url is string => typeof url === "string" && /^https?:\/\/\S+$/.test(url);
  if (iteration !== undefined) {
    if (!Number.isSafeInteger(iteration) || iteration < 1 || atifUrls !== undefined || !isUrl(atifUrl)) {
      throw new ObservationRequestError("An iteration observation requires a positive iteration and exactly one atifUrl");
    }
    return [atifUrl];
  }
  if (atifUrl !== undefined || !Array.isArray(atifUrls) || !atifUrls.length || !atifUrls.every(isUrl)) {
    throw new ObservationRequestError("A run observation requires a nonempty ordered atifUrls array");
  }
  return atifUrls;
}

/** Preserve worker order even if downloads complete out of order. An unreadable
 * supplied capture is an error, not evidence that the observation is false. */
export async function loadObservationEvidence(
  urls: string[], iteration: number | undefined, download: (url: string) => Promise<unknown>,
): Promise<ObservationEvidence> {
  const captures = await Promise.all(urls.map(async (url, index) => {
    try {
      return parseObservationCapture(await download(url));
    } catch (error) {
      throw new Error(`Failed to load observation ATIF capture ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }));
  return { scope: iteration ?? "run", captures };
}

/** A single read-only, paged navigator avoids either truncating a command's
 * output or granting the model another filesystem root to recover it. */
export function createObservationTool({ captures, scope }: ObservationEvidence) {
  return defineTool("read_observation_trajectory", {
    description: "Inspect captured ATIF evidence in supplied order. With no capture, list captures. With a capture, list available tools and agent steps. With capture and entry, read that entry's JSON, including call arguments and results. Continue pages with nextOffset.",
    skipPermission: true,
    parameters: {
      type: "object",
      properties: {
        capture: { type: "integer", minimum: 1, description: "1-based capture position in the supplied evidence (not necessarily an iteration number)." },
        entry: { type: "integer", minimum: 1, description: "1-based entry position within this capture." },
        offset: { type: "integer", minimum: 0, description: "Zero-based list or text offset, default 0." },
      },
    },
    handler: ({ capture, entry, offset = 0 }: { capture?: number; entry?: number; offset?: number }) => {
      if (!Number.isSafeInteger(offset) || offset < 0) return { error: "Invalid offset" };
      if (capture === undefined) {
        if (entry !== undefined) return { error: "Specify a capture before an entry" };
        return {
          scope, captures: captures.slice(offset, offset + 50).map((items, i) => ({ capture: offset + i + 1, entries: items.length })),
          nextOffset: offset + 50 < captures.length ? offset + 50 : null,
        };
      }
      const entries = captures[capture - 1];
      if (!Number.isSafeInteger(capture) || !entries) return { error: "Unknown capture" };
      if (entry === undefined) {
        return {
          entries: entries.slice(offset, offset + 50).map(({ label }, i) => ({ entry: offset + i + 1, label: label.slice(0, 256) })),
          nextOffset: offset + 50 < entries.length ? offset + 50 : null,
        };
      }
      const item = entries[entry - 1];
      if (!Number.isSafeInteger(entry) || !item) return { error: "Unknown entry in this capture" };
      const text = JSON.stringify(item.detail);
      return { text: text.slice(offset, offset + 8000), nextOffset: offset + 8000 < text.length ? offset + 8000 : null };
    },
  });
}
