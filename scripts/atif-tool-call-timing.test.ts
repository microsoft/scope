// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runACPSession as runCopilot } from "../apps/workers/coder-acp-copilot/src/acp-client.js";
import { runACPSession as runClaude } from "../apps/workers/coder-acp-claude-code/src/acp-client.js";
import { AtifHandler } from "../apps/workers/post-processor/src/handlers/atif-handler.js";
import type { HandlerContext } from "../apps/workers/post-processor/src/types.js";
import { loadAgentBehaviorTaxonomy } from "../packages/ax-taxonomy/src/index.js";
import { makeEntry, makeHar } from "../packages/shared/src/har/test-helpers.js";
import { runMultiTurnLoop } from "../packages/shared/src/judge/multi-turn-loop.js";
import type { BlobStorage, ConversationTurn, ToolCall } from "../packages/shared/src/index.js";
import { evaluate, parseScopeAtif } from "../packages/taxonomy-engine/src/index.js";

// An offline JSON-RPC peer exercises the actual ACP connection and worker callbacks.
// Five calls have the same title; they finish out of order or the prompt is cancelled.
const peer = `
  const send = msg => console.log(JSON.stringify({jsonrpc: "2.0", ...msg}));
  const notify = update => send({method: "session/update", params: {sessionId: "s", update}});
  require("node:readline").createInterface({input: process.stdin}).on("line", line => {
    const {id, method} = JSON.parse(line);
    if (method === "initialize") send({id, result: {protocolVersion: 1, agentCapabilities: {}, authMethods: [],
      agentInfo: process.argv[2] === "coder-acp-claude-code" ? {name: "@agentclientprotocol/claude-agent-acp", version: "0.52.0"} : undefined}});
    if (method === "session/new") send({id, result: {sessionId: "s"}});
    if (method === "session/prompt") {
      for (const toolCallId of ["a", "b", "c", "d", "e"]) notify({sessionUpdate: "tool_call", toolCallId, title: "query", status: "pending"});
      if (process.argv[1] === "ambiguous-har") {
        for (let i = 0; i < 2; i++) notify({sessionUpdate: "tool_call", toolCallId: "unannounced", title: "duplicate id"});
      }
      for (const toolCallId of ["a", "b", "c", "d", "e"]) {
        if (toolCallId !== "a" || !["cancelled", "still-pending", "no-terminal", "no-start"].includes(process.argv[1])) {
          notify({sessionUpdate: "tool_call_update", toolCallId, status: "in_progress"});
        }
      }
      notify({sessionUpdate: "agent_thought_chunk", content: {type: "text", text: "advance fixture clock"}});
      for (const toolCallId of ["e", "b", "c", "d"]) notify({sessionUpdate: "tool_call_update", toolCallId, status: "completed"});
      if (process.argv[1] === "raw-code") notify({sessionUpdate: "tool_call_update", toolCallId: "a", status: "failed", rawOutput: {error: {code: "ETIMEDOUT", message: "private-output"}, token: "private-token"}});
      if (process.argv[1] === "still-pending") notify({sessionUpdate: "tool_call_update", toolCallId: "a", status: "pending"});
      if (["end_turn", "internal-har", "missing-har", "ambiguous-har", "slow-completion", "no-start"].includes(process.argv[1])) notify({sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed"});
      send({id, result: {stopReason: process.argv[1] === "cancelled" ? "cancelled" : "end_turn"}});
    }
  });`;

const start = "2026-01-01T00:00:00.000Z";
const requestId = "fixture-request", runId = "fixture-run", iteration = 3;
const prefix = `${requestId}/runs/${runId}/iteration-${iteration}`;
const baseUrl = "https://fixture.invalid/snapshots/";
const log = async () => {};
afterEach(() => vi.useRealTimers());

const cases = [
  ["cancelled", "current", undefined],
  ["end_turn", "current", false],
  ["raw-code", "current", undefined],
  ["still-pending", "current", undefined],
  ["slow-completion", "current", undefined],
  ["no-terminal", "current", undefined],
  ["no-start", "current", undefined],
  ["cancelled", "other-run", undefined],
  ["cancelled", "duplicate-rows", undefined],
  ["cancelled", "unreadable", undefined],
  ["end_turn", "har-only", undefined],
] as const;
const adapters = [
  { workerName: "coder-acp-copilot", runSession: runCopilot },
  { workerName: "coder-acp-claude-code", runSession: runClaude },
] as const;
const scenarios = adapters.flatMap(adapter =>
  ([
    ...cases,
    // The pinned Claude adapter reserves these names. They are not global exclusions.
    ["internal-har", "current", adapter.workerName === "coder-acp-claude-code" ? false : undefined],
    ["missing-har", "current", undefined],
    ["ambiguous-har", "current", undefined],
  ] as const).flatMap(([stop, sidecar, observed]) => {
    const known = { ...adapter, stop, sidecar, observed, installVersion: "0.52.0" };
    return stop === "internal-har" && adapter.runSession === runClaude
      ? [known, { ...known, installVersion: "0.0.0-unverified", observed: undefined }] : [known];
  }));

it.each(scenarios)("$workerName saves and evaluates $stop / $sidecar evidence ($installVersion)", async ({
  workerName, runSession, stop, sidecar, observed, installVersion,
}) => {
  const dir = await mkdtemp(join(tmpdir(), "atif-timing-test-"));
  const harFilePath = join(dir, "capture.har");
  const duration = stop === "still-pending" || stop === "slow-completion" || stop === "cancelled" ? 30_000 : 5;
  const end = new Date(Date.parse(start) + duration).toISOString();
  try {
    // The HAR's HTTP timestamp deliberately predates execution. Call names and ordering
    // are not unique correlation keys either.
    const extraNames = stop === "internal-har" ? ["TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet"] :
      stop === "missing-har" ? ["mcp__db__TodoWrite"] : stop === "ambiguous-har" ? ["TodoWrite"] : [];
    const harOnly = new Map(extraNames.map((name, i) => [i === 0 ? "unannounced" : `unannounced-${i}`, name]));
    const ids = ["b", "e", "a", "d", "c", ...harOnly.keys()];
    const toolName = (id: string) => harOnly.get(id) ?? "query";
    // Both production session adapters receive ACP notifications, but their HARs
    // can encode the same invocations in different provider wire formats.
    const anthropic = workerName === "coder-acp-claude-code";
    const responseBody = anthropic
      ? ids.map((id, index) => `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start", index, content_block: { type: "tool_use", id, name: toolName(id), input: {} },
        })}\n\n`).join("")
      : `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: ids.map((id, index) => ({
          id, index, function: { name: toolName(id), arguments: "{}" },
        })) } }] })}\n`;
    await writeFile(harFilePath, JSON.stringify(makeHar([makeEntry({
      ...(anthropic && { url: "https://api.anthropic.com/v1/messages" }),
      requestBody: { model: "fixture", messages: [{ role: "user", content: "query" }] },
      responseBody,
    })])));

    // Only the blob/database boundaries are replaced. Keep the serialized uploaded
    // bytes, not references to the original trajectory or worker data structures.
    let rows = "", saved = "";
    const getToolCalls = vi.fn(async () => {
      if (sidecar === "unreadable") throw new Error("unreadable fixture");
      const calls = rows.split("\n").map((line): ToolCall => JSON.parse(line));
      return sidecar === "duplicate-rows" ? [...calls, ...calls] : calls;
    });
    const storage: Pick<BlobStorage, "uploadFile" | "uploadWorkspaceSnapshot" | "writeToolCalls" |
      "getToolCallsBlobUrl" | "downloadBlobToBuffer" | "getToolCalls" | "uploadJson"> = {
      uploadFile: async (_: string, name: string) => baseUrl + name,
      uploadWorkspaceSnapshot: async () => baseUrl + "snapshot",
      writeToolCalls: async (req: string, run: string, iter: number, calls: ToolCall[]) => {
        expect([req, run, iter]).toEqual([requestId, runId, iteration]);
        rows = calls.map(call => JSON.stringify(call)).join("\n");
      },
      getToolCallsBlobUrl: () => `${baseUrl}${prefix}/tool-calls.jsonl`,
      downloadBlobToBuffer: async () => readFile(harFilePath),
      getToolCalls,
      uploadJson: async (name: string, value: unknown) => {
        expect(name).toBe(`${prefix}/owner/atif.trajectory.json`);
        saved = JSON.stringify(value);
        return baseUrl + name;
      },
    };

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    const { turns } = await runMultiTurnLoop({
      requestId, runId, iterationOffset: iteration - 1, log, workspacePath: dir,
      blobStorage: storage as BlobStorage, maxIterations: 1, task: "query",
      processor: {
        workerName,
        async processMessage(prompt, _, options) {
          await runSession(prompt, {
            command: process.execPath, args: ["-e", peer, stop, workerName], cwd: dir,
            env: { CLAUDE_CODE_ACP_VERSION: installVersion },
            onToolCallTimings: options?.onToolCallTimings,
            onLog: msg => { if (msg.startsWith("[Thinking] advance fixture clock")) vi.setSystemTime(end); },
          });
          return { harFilePath };
        },
      },
    });
    expect(turns[0].toolCallsUrl).toBe(`${baseUrl}${prefix}/tool-calls.jsonl`);
    const turn: ConversationTurn = { ...turns[0] };
    if (sidecar === "other-run") turn.toolCallsUrl = turn.toolCallsUrl!.replace(runId, "earlier-run");
    if (sidecar === "har-only") delete turn.toolCallsUrl;
    const collection: Pick<HandlerContext["collection"], "findOne" | "updateOne"> = {
      findOne: vi.fn().mockResolvedValue({ _id: requestId, run: { _id: runId, turns: [turn] } }),
      updateOne: vi.fn().mockResolvedValue({ matchedCount: 1 }),
    };
    await new AtifHandler().process({ type: "atif", requestId, runId, iteration }, {
      blobStorage: storage as HandlerContext["blobStorage"], collection: collection as HandlerContext["collection"],
      claimId: "owner", ownerFilter: { _id: requestId, "run._id": runId }, log,
    });

    const atif = parseScopeAtif(JSON.parse(saved));
    const calls = atif.steps.flatMap(step => step.tool_calls ?? []);
    expect(calls.map(call => call.tool_call_id)).toEqual(ids);
    expect(rows + saved).not.toMatch(/private-output|private-token|"outcome"|"progress_interrupted"/);
    if (sidecar === "current") {
      expect(getToolCalls).toHaveBeenCalledWith(requestId, runId, iteration);
      for (const call of calls) {
        const scope = call.extra?.scope;
        if (harOnly.has(call.tool_call_id)) {
          expect(scope).toEqual(anthropic && stop === "internal-har" && installVersion === "0.52.0"
            ? { tool_role: "agent_internal" } : undefined);
        } else if (call.tool_call_id === "a" && stop === "no-start") {
          expect(scope).toEqual({ announced_at: start, ended_at: end,
            reported_status: { value: "completed", observed_at: end } });
        } else if (call.tool_call_id !== "a" || !["cancelled", "raw-code", "still-pending", "no-terminal"].includes(stop)) {
          expect(scope).toEqual({ announced_at: start, started_at: start, ended_at: end, duration_ms: duration,
            reported_status: { value: "completed", observed_at: end } });
        } else if (stop === "raw-code") {
          expect(scope).toEqual({ announced_at: start, started_at: start, ended_at: end, duration_ms: duration,
            reported_status: { value: "failed", observed_at: end }, raw_output: {
              kind: "object", phase: "update", observed_at: end, error: { code: "ETIMEDOUT" },
            } });
        } else {
          expect(scope).toEqual({ announced_at: start,
            reported_status: { value: "pending", observed_at: stop === "still-pending" ? end : start },
            ...(stop === "cancelled" && { open_at_boundary: { scope: "turn", reason: "cancelled", observed_at: end } }),
          });
        }
      }
    } else {
      if (sidecar === "har-only" || sidecar === "other-run") expect(getToolCalls).not.toHaveBeenCalled();
      expect(calls.every(call => !call.extra?.scope)).toBe(true);
    }

    // Evaluate the saved artifact with the shipped YAML policy, not a local scoring shortcut.
    const taxonomy = await loadAgentBehaviorTaxonomy();
    const [result] = await evaluate({ atif, taxonomy }, ["beh-timeout"]);
    expect(result).toMatchObject({ status: "succeeded", result: observed === undefined
      ? { state: "indeterminate" } : { state: "completed", observed } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
