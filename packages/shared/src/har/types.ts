// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";

/** Only public error identifiers can cross the raw-output boundary, never arbitrary strings. */
export const acpRawErrorCodeSchema = z.union([
  z.enum(["EACCES", "ECANCELED", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "EIO",
    "ENETUNREACH", "ENOENT", "EPIPE", "ETIMEDOUT"]),
  z.int().min(-32768).max(-32000), // JSON-RPC reserved error codes
]);

/** Source-qualified facts, not an interpretation of why a tool stopped. */
export const copilotAcpFactsSchema = z.strictObject({
  status: z.strictObject({
    value: z.enum(["pending", "in_progress", "completed", "failed"]),
    observed_at: z.iso.datetime(),
  }).optional(),
  raw_output: z.strictObject({
    notification: z.enum(["tool_call", "tool_call_update"]),
    observed_at: z.iso.datetime(),
    kind: z.enum(["null", "boolean", "number", "string", "array", "object"]),
    error: z.strictObject({ code: acpRawErrorCodeSchema }).optional(),
  }).optional(),
  open_at_prompt_boundary: z.strictObject({
    event: z.enum(["prompt_cancelled", "worker_session_deadline"]),
    observed_at: z.iso.datetime(),
  }).optional(),
});

/** Only an observed tool terminal, not the end of the prompt, supplies ended_at/duration_ms. */
export const toolCallTimingSchema = z.strictObject({
  started_at: z.iso.datetime().optional(),
  ended_at: z.iso.datetime().optional(),
  duration_ms: z.number().nonnegative().optional(),
  copilot_acp: copilotAcpFactsSchema,
});
export type ToolCallTiming = z.infer<typeof toolCallTimingSchema>;

/**
 * Tool call extracted from a HAR file.
 * Represents a single tool invocation captured during a coding agent session.
 */
export interface ToolCall {
  /** Tool call ID (from the LLM response) */
  id: string;
  /** Tool/function name */
  name: string;
  /** Tool arguments (parsed JSON) */
  arguments: Record<string, unknown>;
  /** Tool response content (matched by tool_call_id) */
  response?: string;
  /** ISO timestamp of the HTTP request */
  timestamp?: string;
  /** Optional execution evidence; never derived from the HAR timestamp. */
  timing?: ToolCallTiming;
}

/**
 * A single iteration's captured tool calls, labeled with the iteration number
 * it belongs to. The judge assembles an ordered list of these (iterations
 * 1..N) so a criterion can be evaluated against the tool-call history of the
 * *whole run*, not just the iteration currently being judged. This is what lets
 * one-time actions (bootstrap/scaffold commands recorded in an earlier
 * iteration) keep counting as done in later iterations. See scope #1255.
 */
export interface IterationToolCalls {
  /** 1-based iteration number this batch of tool calls was captured in. */
  iteration: number;
  /** The tool calls captured during that iteration. */
  toolCalls: ToolCall[];
}

/**
 * Minimal HAR 1.2 types — just enough for parsing DevProxy output.
 * For full HAR types, use @types/har-format.
 */

export interface HarFile {
  log: HarLog;
}

export interface HarLog {
  version: string;
  creator: { name: string; version: string };
  entries: HarEntry[];
}

export interface HarEntry {
  startedDateTime: string;
  request: HarRequest;
  response: HarResponse;
  time: number;
  /**
   * Chrome DevTools resource type. Set to `"websocket"` by the gateway for a
   * WebSocket connection entry (the `/responses` transport used by gpt-5.x).
   */
  _resourceType?: string;
  /**
   * WebSocket frames captured for a WebSocket connection entry (gateway
   * convention). Present only when the entry carries a WebSocket connection;
   * absent for the HTTP entries produced by DevProxy.
   */
  _webSocketMessages?: HarWebSocketMessage[];
}

/**
 * A single captured WebSocket frame (Chrome DevTools / gateway HAR convention).
 *
 * For the OpenAI Responses API over WebSocket, `send` frames carry the client's
 * `response.create` messages (with the accumulated `input[]` transcript) and
 * `receive` frames carry the server's streamed response events (the same objects
 * as SSE `data:` payloads).
 */
export interface HarWebSocketMessage {
  /** Frame direction: `"send"` (client→server) or `"receive"` (server→client). */
  type: "send" | "receive";
  /** Fractional seconds since the Unix epoch when the frame was observed. */
  time: number;
  /** WebSocket opcode: 1 = text (JSON payload), 2 = binary. */
  opcode: number;
  /** Frame payload. For text frames (opcode 1) this is the JSON string. */
  data: string;
}

export interface HarRequest {
  method: string;
  url: string;
  httpVersion: string;
  headers: HarNameValue[];
  queryString: HarNameValue[];
  headersSize: number;
  bodySize: number;
  postData?: {
    mimeType: string;
    text?: string;
    params?: HarNameValue[];
  };
}

export interface HarResponse {
  status: number;
  statusText: string;
  httpVersion: string;
  headers: HarNameValue[];
  content: {
    size: number;
    compression?: number;
    mimeType: string;
    text?: string;
    encoding?: string;
  };
  headersSize: number;
  bodySize: number;
  redirectURL: string;
}

export interface HarNameValue {
  name: string;
  value: string;
}
