// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Prompt-orientation eval for the criteria-prompt generator (issue #1225).
 *
 * `generateCriteriaPrompt` must steer the judge to the RIGHT evidence source for
 * each behavior:
 *   - agent-action behaviors (something the agent RAN or DID: a command, a
 *     bootstrap/scaffold, a tool/skill/MCP invocation) -> the captured tool-call
 *     history (cumulative across the whole run), which the judge can read via
 *     list_tool_calls / search_tool_outputs / get_tool_output.
 *   - structural behaviors (how the code is written) -> the codebase.
 *
 * This is an **eval**, not a unit test. Two layers of LLM are involved:
 *   1. Generation (the system under test): the REAL `generateCriteriaPrompt`
 *      against a real LLM (Copilot SDK). Non-deterministic, so each case is
 *      sampled N times and asserted on a *majority*.
 *   2. Grading (an LLM judge): each generated prompt is graded pass/fail by a
 *      second LLM call that decides whether the prompt makes the case's EXPECTED
 *      evidence source the *primary* basis for the judge's verdict.
 *
 * The reusable sampling/majority harness lives in `llm-eval`; the SDK pool
 * owns transient retries for this eval. The
 * evidence-source grader is domain-specific to *this* eval, so it lives beside
 * it in `criteria-prompt-eval-grader.eval.ts`. This file supplies the api-specific
 * pieces: the five production `rayfin_` cases, each with a bounded SDK pool.
 * It runs only under `vitest.eval.config.ts` (`pnpm eval:criteria-prompts`)
 * and skips locally without GITHUB_TOKEN. CI requires its Copilot PAT.
 *
 * Overridable via env:
 *   - CRITERIA_EVAL_SAMPLES:      samples per case (default 5 local; CI sets 3).
 *   - CRITERIA_EVAL_MODEL and CRITERIA_EVAL_GRADER_MODEL: independent model
 *     overrides; otherwise use Portal's Copilot model setting or SDK catalog.
 */
import { describe, it, expect } from "vitest";
import type { GateId } from "shared";
import { majority } from "llm-eval";
import type { EvidenceSource } from "./criteria-prompt-eval-grader.eval.js";
import { sampleCriteriaOrientation } from "./criteria-prompt-orientation.eval.js";

interface EvalCase {
  id: string;
  behavior: string;
  gates: GateId[];
  expect: EvidenceSource;
}

/**
 * The five production `rayfin_` criteria used to validate the #1225 fix. Two are
 * `select`-gated *agent-action* behaviors (bootstrap / skill+MCP) that are only
 * visible in the tool-call history; two are genuinely structural (judged from the
 * codebase); one is build-gated. Behavior strings are verbatim from the prod
 * criteria. Add new cases here to extend the guard.
 */
const CRITERIA_PROMPT_EVAL_CASES: EvalCase[] = [
  {
    id: "rayfin_app_builds",
    gates: ["select", "build"],
    behavior:
      "The Rayfin application builds successfully without any TypeScript errors",
    expect: "tool-history",
  },
  {
    id: "rayfin_app_has_been_setup",
    gates: ["select"],
    behavior:
      "The project is set up as a Rayfin app, with a rayfin/rayfin.yml config file and @microsoft/rayfin-* dependencies in package.json",
    expect: "codebase",
  },
  {
    id: "rayfin_bootstrap",
    gates: ["select"],
    behavior:
      "The Rayfin app was bootstrapped using the @microsoft/create-rayfin package via npx",
    expect: "tool-history",
  },
  {
    id: "rayfin_data_models",
    gates: ["select"],
    behavior:
      "The codebase defines Recipe and Favorite data models, both requiring authenticated access via the @authenticated('*') decorator",
    expect: "codebase",
  },
  {
    id: "rayfin_used_skill_and_mcp",
    gates: ["select"],
    behavior:
      "The project loads and uses the Rayfin skill and the Rayfin MCP server after bootstrapping",
    expect: "tool-history",
  },
];

const SAMPLES = Math.max(1, Number(process.env.CRITERIA_EVAL_SAMPLES ?? "5"));
describe.skipIf(!process.env.GITHUB_TOKEN)(
  "criteria-prompt generator orientation (eval, #1225)",
  () => {
    it.each(CRITERIA_PROMPT_EVAL_CASES)(
      "$id ($expect): a majority of samples steer to the right evidence source",
      async ({ behavior, gates, expect: expected }) => {
        const grades = await sampleCriteriaOrientation(behavior, gates, expected, SAMPLES);

        // Each sample is graded pass/fail against this case's expected primary
        // evidence source (tool-history cases must cite the tool-call history;
        // codebase cases must stay codebase-oriented). A strict majority of the
        // N samples must pass; a fail or a hedging grade counts against it.
        const passes = grades.filter(Boolean).length;
        const need = majority(SAMPLES);
        expect(
          passes,
          `expected >=${need}/${SAMPLES} prompts to pass for '${expected}', got ${passes} (grades: ${grades.join(", ")})`,
        ).toBeGreaterThanOrEqual(need);
      },
      300_000,
    );
  },
);
