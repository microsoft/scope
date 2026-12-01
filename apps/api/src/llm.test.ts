// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock isUnexpected so our fake responses are always treated as success.
vi.mock("@azure-rest/ai-inference", () => ({
  isUnexpected: () => false,
}));

// Mock the inference client acquisition; the per-test `postSpy` drives responses.
const postSpy = vi.fn();
vi.mock("./llm-token.js", () => ({
  completePortalLlm: vi.fn(async (request: {
    messages: Array<{ role: string; content: string }>;
    model: string;
    temperature: number;
    max_tokens: number;
  }, explicitModel?: string) => {
    const { postAdaptiveChatCompletion } = await import("./adaptive-chat-completions.js");
    const response = await postAdaptiveChatCompletion({
      endpoint: "https://test.example.com/models",
      model: explicitModel || request.model,
      messages: request.messages,
      temperature: request.temperature,
      maxTokens: request.max_tokens,
      send: (body) => postSpy({ body }),
    });
    return response.body.choices[0].message.content;
  }),
  isLlmAvailable: () => true,
}));

import { generateCriteriaPrompt, type ExistingCriterion } from "./llm.js";
import { clearChatCompletionCompatibilityCache } from "./adaptive-chat-completions.js";

/** Wrap a JSON payload in the chat-completions response envelope. */
function reply(payload: unknown) {
  return { body: { choices: [{ message: { content: JSON.stringify(payload) } }] } };
}

/** Classify a request by its system prompt so the mock can branch. */
function kindOf(body: any): "author" | "parents" | "children" {
  const system: string = body.messages[0].content;
  if (system.includes("writing evaluation criteria")) return "author";
  // Suggestion prompts embed the directional relationship wording.
  if (system.includes("PREREQUISITES of the new criterion")) return "parents";
  return "children";
}

beforeEach(() => {
  postSpy.mockReset();
  clearChatCompletionCompatibilityCache();
});

describe("generateCriteriaPrompt — gate-aware suggestions", () => {
  const existing: ExistingCriterion[] = [
    { id: "build_a", prompt: "build a", gates: ["select", "build"] },
    { id: "select_b", prompt: "select b", gates: ["select"] },
    { id: "test_c", prompt: "test c", gates: ["select", "build", "test"] },
  ];

  it.each([
    { kind: undefined, prefix: "gate" },
    { kind: "observation" as const, prefix: "obs" },
  ])("restricts both prompts and returned IDs to the authored kind ($prefix)", async ({ kind, prefix }) => {
    // Neither an unrestricted gate nor a legacy gate is an observation.
    const mixed: ExistingCriterion[] = [
      { id: "gate_parent", prompt: "Legacy gate" },
      { id: "gate_child", prompt: "Unrestricted gate", kind: "gate" },
      { id: "obs_parent", prompt: "Observation", kind: "observation" },
      { id: "obs_child", prompt: "Another observation", kind: "observation" },
    ];
    const seen: string[] = [];
    postSpy.mockImplementation(async ({ body }) => {
      const direction = kindOf(body);
      if (direction === "author") return reply({ prompt: "p", suggestedId: "x" });
      seen.push(body.messages[1].content);
      // Include a cross-kind ID even though the model never saw it.
      const edge = direction === "parents" ? "parent" : "child";
      return reply({ suggestions: [`gate_${edge}`, `obs_${edge}`] });
    });

    const result = await generateCriteriaPrompt("behave", mixed, undefined, undefined, kind);
    expect(seen).toHaveLength(2);
    for (const prompt of seen) {
      expect(prompt).toContain(`${prefix}_parent:`);
      expect(prompt).toContain(`${prefix}_child:`);
      expect(prompt).not.toContain(prefix === "gate" ? "obs_" : "gate_");
    }
    expect(result.suggestedParents).toEqual([`${prefix}_parent`]);
    expect(result.suggestedChildren).toEqual([`${prefix}_child`]);
  });

  it("splits parent/child pools by the gate invariant", async () => {
    const seen: Record<string, string[]> = { parents: [], children: [] };
    postSpy.mockImplementation(async ({ body }: any) => {
      const kind = kindOf(body);
      if (kind === "author") return reply({ prompt: "p", suggestedId: "new_one" });
      // Record which candidate ids were offered to each suggestion call.
      const ids = (body.messages[1].content.match(/^- (\w+):/gm) ?? []).map((l: string) =>
        l.replace(/^- (\w+):.*/, "$1"),
      );
      seen[kind] = ids;
      return reply({ suggestions: [] });
    });

    // New criterion at ["select", "build"]: a parent must be compatible with
    // both gates (gates ⊇ {select,build}); a child must be a subset.
    await generateCriteriaPrompt("behave", existing, ["select", "build"]);

    // Parents: build_a ({select,build} ⊇) and test_c ({select,build,test} ⊇). Not select_b.
    expect(seen.parents.sort()).toEqual(["build_a", "test_c"]);
    // Children: build_a ({select,build} ⊆) and select_b ({select} ⊆). Not test_c.
    expect(seen.children.sort()).toEqual(["build_a", "select_b"]);
  });

  it("post-filters model suggestions outside the pool", async () => {
    postSpy.mockImplementation(async ({ body }: any) => {
      const kind = kindOf(body);
      if (kind === "author") return reply({ prompt: "p", suggestedId: "x" });
      if (kind === "parents") return reply({ suggestions: ["build_a", "select_b"] }); // select_b not a valid parent
      return reply({ suggestions: ["select_b", "test_c"] }); // test_c not a valid child
    });

    const res = await generateCriteriaPrompt("behave", existing, ["select", "build"]);

    expect(res.suggestedParents).toEqual(["build_a"]);
    expect(res.suggestedChildren).toEqual(["select_b"]);
  });

  it("reconciles a contradictory id by keeping the parent edge and dropping it from children", async () => {
    // The independent parent/child calls can both return the same id for a
    // tightly-coupled pair (a logical 2-cycle). Reconciliation must prefer the
    // parent edge and remove the id from the child set, while keeping any other
    // legitimate child.
    postSpy.mockImplementation(async ({ body }: any) => {
      const kind = kindOf(body);
      if (kind === "author") return reply({ prompt: "p", suggestedId: "x" });
      if (kind === "parents") return reply({ suggestions: ["build_a"] });
      // build_a is contradictory (also a parent); select_b is a genuine child.
      return reply({ suggestions: ["build_a", "select_b"] });
    });

    const res = await generateCriteriaPrompt("behave", existing, ["select", "build"]);

    expect(res.suggestedParents).toEqual(["build_a"]);
    // build_a removed (kept as parent), the legitimate child retained.
    expect(res.suggestedChildren).toEqual(["select_b"]);
  });

  it("issues all three calls in parallel", async () => {
    postSpy.mockImplementation(async ({ body }: any) => {
      const kind = kindOf(body);
      if (kind === "author") return reply({ prompt: "p", suggestedId: "x" });
      return reply({ suggestions: [] });
    });

    await generateCriteriaPrompt("behave", existing, ["select"]);
    expect(postSpy).toHaveBeenCalledTimes(3);
  });

  it("uses the model-independent modern request shape initially", async () => {
    postSpy.mockImplementation(async ({ body }: any) => {
      const kind = kindOf(body);
      if (kind === "author") return reply({ prompt: "p", suggestedId: "x" });
      return reply({ suggestions: [] });
    });

    await generateCriteriaPrompt("behave", existing, undefined, "gpt-5.4-mini");

    for (const [{ body }] of postSpy.mock.calls) {
      expect(body).toMatchObject({
        model: "gpt-5.4-mini",
        max_completion_tokens: 512,
        temperature: 0.3,
      });
      expect(body).not.toHaveProperty("max_tokens");
    }
  });

  it("degrades a failed suggestion call to [] without failing generation", async () => {
    postSpy.mockImplementation(async ({ body }: any) => {
      const kind = kindOf(body);
      if (kind === "author") return reply({ prompt: "authored", suggestedId: "x" });
      if (kind === "children") throw new Error("boom");
      return reply({ suggestions: ["build_a"] });
    });

    const res = await generateCriteriaPrompt("behave", existing, ["select", "build"]);

    expect(res.prompt).toBe("authored");
    expect(res.suggestedParents).toEqual(["build_a"]);
    expect(res.suggestedChildren).toEqual([]);
  });

  it("throws when the author call fails", async () => {
    postSpy.mockImplementation(async ({ body }: any) => {
      const kind = kindOf(body);
      if (kind === "author") throw new Error("author down");
      return reply({ suggestions: [] });
    });

    await expect(generateCriteriaPrompt("behave", existing, ["select"])).rejects.toThrow("author down");
  });

  it("uses the full list for both pools when gates are omitted (backward compatible)", async () => {
    const seen: Record<string, number> = { parents: 0, children: 0 };
    postSpy.mockImplementation(async ({ body }: any) => {
      const kind = kindOf(body);
      if (kind === "author") return reply({ prompt: "p", suggestedId: "x" });
      seen[kind] = (body.messages[1].content.match(/^- /gm) ?? []).length;
      return reply({ suggestions: [] });
    });

    await generateCriteriaPrompt("behave", existing);

    expect(seen.parents).toBe(existing.length);
    expect(seen.children).toBe(existing.length);
  });

  it("steers the author prompt toward captured tool output for tool-output gates", async () => {
    let authorUserMsg = "";
    postSpy.mockImplementation(async ({ body }: any) => {
      const kind = kindOf(body);
      if (kind === "author") {
        authorUserMsg = body.messages[1].content;
        return reply({ prompt: "p", suggestedId: "x" });
      }
      return reply({ suggestions: [] });
    });

    await generateCriteriaPrompt("project builds", existing, ["build"]);

    expect(authorUserMsg).toContain("build gate");
    expect(authorUserMsg).toMatch(/tool output/i);
  });

  it("presents both sources for a select-gated criterion and elevates the captured tool-call history for agent-action behaviors", async () => {
    let authorUserMsg = "";
    postSpy.mockImplementation(async ({ body }: any) => {
      const kind = kindOf(body);
      if (kind === "author") {
        authorUserMsg = body.messages[1].content;
        return reply({ prompt: "p", suggestedId: "x" });
      }
      return reply({ suggestions: [] });
    });

    await generateCriteriaPrompt("uses typescript", existing, ["select"]);

    expect(authorUserMsg).toContain("select gate");
    // The codebase stays an option for structural / how-the-code-is-written behaviors...
    expect(authorUserMsg).toMatch(/codebase/i);
    // ...but the select hint must NOT force "primarily from the codebase": that lead
    // made the model drop tool-history mentions for select-gated agent-action
    // criteria (e.g. "ran npx bootstrap", "used a skill + MCP"). See #1225.
    expect(authorUserMsg).not.toMatch(/primarily from the codebase/i);
    // For behaviors about what the agent actually did or ran, the captured tool-call
    // history is the PRIMARY evidence even under the select gate.
    expect(authorUserMsg).toMatch(/tool-call history/i);
    expect(authorUserMsg).toMatch(/primary evidence/i);
  });

  it("advertises the full captured tool-call history in the author system prompt, not just gate commands", async () => {
    let authorSystemMsg = "";
    postSpy.mockImplementation(async ({ body }: any) => {
      const kind = kindOf(body);
      if (kind === "author") {
        authorSystemMsg = body.messages[0].content;
        return reply({ prompt: "p", suggestedId: "x" });
      }
      return reply({ suggestions: [] });
    });

    await generateCriteriaPrompt("agent curled the running server", existing, ["select"]);

    // The generator must convey that the judge sees the agent's ENTIRE captured
    // tool-call history — not only build/test/run/deploy gate commands. See #1225.
    expect(authorSystemMsg).toMatch(/tool-call history/i);
    expect(authorSystemMsg).toMatch(/any other command or tool/i);
  });
});
