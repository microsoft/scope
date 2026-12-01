// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Tool } from "@github/copilot-sdk";
import { BlobStorage, JudgeClient, type CriteriaConfig, type JudgeEvaluateRequest } from "shared";
import { evaluateWorkspace } from "./judge-agent.js";
import { JudgeStrategy } from "./judge-strategies.js";
import { FeedbackGenerator } from "./feedback-generator.js";
import { loadObservationEvidence, observationSources } from "./observation-evidence.js";

const provider = vi.hoisted(() => ({ getAll: vi.fn(), resolveWithAncestors: vi.fn() }));
vi.mock("shared/criteria-provider-factory", () => ({ createCriteriaProvider: () => provider, getCriteriaProvider: () => provider }));

// Inject only the model transport. The actual strategy composes the request,
// registers tools, parses the answer, and determines whether feedback is due.
const transport = JudgeStrategy.prototype as unknown as {
  doRunCopilotSession(tools: Tool[], system: string, user: string): Promise<string>;
};
const first = "https://store/snapshots/first";
const second = "https://store/snapshots/second";
const base: JudgeEvaluateRequest = {
  snapshotUrl: "https://store/snapshots/final", projectId: "project", criteria: ["cycled"],
  passedObservationParents: ["parent"], purpose: "observation", conversationHistory: [],
};
const criterion = { id: "cycled", prompt: "The agent added and later removed a package.", kind: "observation", dependsOn: ["parent"] } satisfies CriteriaConfig;
const parent = { id: "parent", prompt: "A package manager is available.", kind: "observation" } satisfies CriteriaConfig;
const capture = (action: string) => ({
  steps: [
    { source: "system", message: "not trajectory evidence" },
    { source: "agent", is_copied_context: true, message: "not a new action" },
    // Both captures deliberately restart step and call IDs.
    { source: "agent", step_id: 1, tool_calls: [{ tool_call_id: "one", function_name: "bash", arguments: { command: action } }],
      observation: { results: [{ source_call_id: "one", content: "ok" }] } },
  ],
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("standalone observation evaluation", () => {
  beforeEach(() => vi.stubEnv("CRITERIA_API_URL", "http://fixture.invalid"));

  it("never substitutes a filesystem criterion for the requested project's observation", async () => {
    vi.stubEnv("CRITERIA_API_URL", undefined);
    await expect(evaluateWorkspace({ ...base, workspacePath: ".", observation: { scope: "run", captures: [[]] } }))
      .rejects.toThrow("filesystem criteria are not project-scoped");
    expect(provider.getAll).not.toHaveBeenCalled();
  });

  it.each(["bundled", "independent"] as const)("uses exact evidence in both scopes (%s)", async (strategy) => {
    vi.stubEnv("JUDGE_STRATEGY", strategy);
    const feedback = vi.spyOn(FeedbackGenerator.prototype, "generateFeedback").mockRejectedValue(new Error("not for observations"));
    provider.getAll.mockResolvedValue([{ ...criterion, subject: "run" }, parent]);
    const docs = new Map([[first, capture("add demo")], [second, capture("remove demo")]]);
    const download = vi.fn(async (url: string) => docs.get(url));
    const model = vi.spyOn(transport, "doRunCopilotSession").mockImplementation(async (tools, system, user) => {
      expect(system).toContain("read_observation_trajectory");
      expect(user).toContain(criterion.prompt);
      expect(user).not.toContain("parent");
      expect(user).not.toContain("previous gate evidence");
      expect(tools.map((t) => t.name)).not.toContain("read_agent_response");
      expect(tools.map((t) => t.name)).not.toContain("list_tool_calls");

      // Drive the real tool as a model would: enumerate captures/entries and
      // derive a verdict solely from accessible ordered command evidence.
      const read = tools.find((t) => t.name === "read_observation_trajectory")?.handler;
      if (!read) throw new Error("Observation tool was not registered");
      const invocation = { sessionId: "s", toolCallId: "tc", toolName: "read_observation_trajectory", arguments: {} };
      const overview = await read({}, invocation) as { captures: { capture: number; entries: number }[] };
      const commands: string[] = [];
      for (const item of overview.captures) {
        expect(item.entries).toBe(1);
        const detail = await read({ capture: item.capture, entry: 1 }, invocation) as { text: string };
        const step: { tool_calls: { arguments: { command: string } }[] } = JSON.parse(detail.text);
        commands.push(step.tool_calls[0].arguments.command);
      }
      const passed = commands.join(",") === "add demo,remove demo";
      const evidence = commands.join("; ");
      return strategy === "independent" ? `${passed ? "PASS" : "FAIL"}:\n${evidence}` :
        JSON.stringify({ results: [{ criterion: criterion.id, passed, feedback: evidence }] });
    });

    async function evaluateRequest(request: JudgeEvaluateRequest) {
      const urls = observationSources(request)!;
      const observation = await loadObservationEvidence(urls, request.iteration, download);
      return evaluateWorkspace({
        ...request, workspacePath: ".", observation, currentAgentResponse: "unrelated claim",
        conversationHistory: [{
          iteration: 1, passed: true, snapshotUrl: base.snapshotUrl, judgeFeedback: "", timestamp: new Date(0),
          criteriaResults: [{ criterionId: "cycled", passed: true, evaluated: true, feedback: "previous gate evidence" }],
        }],
      });
    }

    // An action can span the whole run even though it cannot be witnessed in
    // the final iteration alone. A false verdict retains only its own evidence.
    const run = await evaluateRequest({ ...base, atifUrls: [first, second] });
    expect(run).toMatchObject({ passed: true, feedback: "", criteriaResults: [{ criterionId: "cycled", evaluated: true, passed: true, feedback: "add demo; remove demo" }] });
    provider.getAll.mockResolvedValue([{ ...criterion, subject: "iteration" }, parent]);
    const iteration = await evaluateRequest({ ...base, iteration: 2, atifUrl: second });
    expect(iteration).toMatchObject({ passed: false, feedback: "", criteriaResults: [{ criterionId: "cycled", evaluated: true, passed: false, feedback: "remove demo" }] });
    expect(download.mock.calls.flat()).toEqual([first, second, second]);
    expect(model).toHaveBeenCalledTimes(2);
    expect(provider.resolveWithAncestors).not.toHaveBeenCalled();
    expect(feedback).not.toHaveBeenCalled();
  });

  it("rejects missing evidence and mismatched scopes without grading", async () => {
    expect(() => observationSources({ ...base, iteration: 2, atifUrls: [first, second] })).toThrow("exactly one atifUrl");
    expect(() => observationSources({ ...base, atifUrls: [] })).toThrow("nonempty ordered");
    await expect(loadObservationEvidence([first, second], undefined, async (url) => url === first ? capture("add demo") : {}))
      .rejects.toThrow("capture 2: Expected an ATIF document");
    provider.getAll.mockResolvedValue([{ ...criterion, subject: "iteration" }]);
    await expect(evaluateWorkspace({ ...base, workspacePath: ".", observation: { scope: "run", captures: [] } }))
      .rejects.toThrow("active run observation");
    // The catalog changed after the worker's plan. A missing direct parent
    // cannot satisfy this batch even if its ID was supplied as already passed.
    provider.getAll.mockResolvedValue([criterion]);
    await expect(evaluateWorkspace({ ...base, workspacePath: ".", observation: { scope: "run", captures: [[]] } }))
      .rejects.toThrow("unsatisfied prerequisite");
  });

  it("reads exact blob names from Azure and Azurite URLs through configured storage", async () => {
    const storage = new BlobStorage({ storageAccountName: "fixture" });
    const read = vi.spyOn(storage, "downloadBlobToBuffer").mockResolvedValue(Buffer.from(JSON.stringify(capture("read demo"))));
    const urls = ["https://fixture.blob.core.windows.net/snapshots/id%2B1/atif.json", "http://azurite:10000/account/snapshots/id%202/atif.json"];
    const evidence = await loadObservationEvidence(urls, undefined, (url) => storage.downloadJson(url));
    expect(read.mock.calls.flat()).toEqual(["id+1/atif.json", "id 2/atif.json"]);
    expect(evidence.captures.map((entries) => entries.length)).toEqual([1, 1]);
  });

  it("rejects a legacy gate response even if its returned criterion IDs match", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      passed: true, feedback: "All requirements met.",
      criteriaResults: [{ criterionId: "cycled", evaluated: true, passed: true, feedback: "Unscoped evidence." }],
    })));
    await expect(new JudgeClient("http://fixture", { maxRetries: 0 }).evaluate({ ...base, atifUrls: [first] }))
      .rejects.toThrow("update the Judge");
  });

  it.each(["bundled", "independent"] as const)("fails the batch on malformed %s output rather than recording false", async (strategy) => {
    vi.stubEnv("JUDGE_STRATEGY", strategy);
    vi.spyOn(transport, "doRunCopilotSession").mockResolvedValue('{"results":[{"criterion":"cycled","feedback":"unknown"}]}');
    provider.getAll.mockResolvedValue([criterion, parent]);
    await expect(evaluateWorkspace({ ...base, workspacePath: ".", observation: { scope: "run", captures: [[]] } }))
      .rejects.toThrow("Invalid observation verdict");
  });

  it("still generates developer feedback for a failed gate", async () => {
    vi.stubEnv("JUDGE_STRATEGY", "bundled");
    provider.resolveWithAncestors.mockResolvedValue([{ id: "gate", prompt: "A file exists." }]);
    vi.spyOn(transport, "doRunCopilotSession").mockResolvedValue('{"results":[{"criterion":"gate","passed":false,"feedback":"file absent"}]}');
    const feedback = vi.spyOn(FeedbackGenerator.prototype, "generateFeedback").mockResolvedValue({
      feedback: "Add the file.", selectedCriteriaIds: ["gate"],
    });
    const result = await evaluateWorkspace({ workspacePath: ".", criteria: ["gate"], conversationHistory: [] });
    expect(result.feedback).toBe("Add the file.");
    expect(feedback).toHaveBeenCalledOnce();
    expect(provider.resolveWithAncestors).toHaveBeenCalledWith(["gate"]);
  });
});
