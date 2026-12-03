// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { LinkedRunReportEvidence, ReportTemplateSystemPrompt } from "../../../../packages/shared/src/index.js";
import { createReportTools } from "../../../../apps/workers/report-generator/src/tools.js";
import { resolveReportPrompts } from "../../../../apps/workers/report-generator/src/report-queue-processor.js";
import {
  READOUT_SYSTEM_PROMPT,
  composeReadoutUserPrompt,
} from "../../../../apps/workers/readout/src/prompt.js";
import {
  composeExperimentTemplateReportPrompts,
} from "../../../../apps/workers/readout/src/experiment-report-generator.js";
import { synthesizeReadout } from "../../../../apps/workers/readout/src/readout-generator.js";
import type { ExperimentEvidence } from "../../../../apps/workers/readout/src/readout-evidence.js";
import type {
  CompletionOptions,
  ComposedPromptRequest,
  PromptTargetAdapter,
} from "../protocol.js";
import { optionalBoolean, optionalString, record, requiredString } from "../validation.js";
import { normalizeTools } from "./common.js";

interface ReportInput {
  requestId: string;
  reportId: string;
  userPrompt: string;
  systemPrompt?: ReportTemplateSystemPrompt;
  apiBaseUrl: string;
  snapshotsDir: string;
  model?: string;
  evidenceContext?: Record<string, unknown>;
}

function parseReportInput(input: unknown, variant: string): ReportInput {
  const value = record(input);
  const systemPromptContent = optionalString(
    value.systemPromptContent,
    "input.systemPromptContent",
  );
  const requestedMode = optionalString(
    value.systemPromptMode,
    "input.systemPromptMode",
  );
  const mode: ReportTemplateSystemPrompt["mode"] | undefined =
    variant === "append"
      ? "append"
      : variant === "override-control"
        ? "override"
        : requestedMode === "append" || requestedMode === "override"
          ? requestedMode
          : undefined;
  if (requestedMode && !mode) {
    throw new Error("input.systemPromptMode must be 'append' or 'override'");
  }
  if (mode && !systemPromptContent) {
    throw new Error(
      `input.systemPromptContent is required for report variant '${variant}'`,
    );
  }
  return {
    requestId: requiredString(value.requestId, "input.requestId"),
    reportId:
      optionalString(value.reportId, "input.reportId") ?? "prompt-eval-report",
    userPrompt: requiredString(value.userPrompt, "input.userPrompt"),
    apiBaseUrl:
      optionalString(value.apiBaseUrl, "input.apiBaseUrl") ??
      "http://scope.invalid",
    snapshotsDir:
      optionalString(value.snapshotsDir, "input.snapshotsDir") ??
      process.cwd(),
    ...(mode && systemPromptContent
      ? { systemPrompt: { mode, content: systemPromptContent } }
      : {}),
    ...(optionalString(value.model, "input.model")
      ? { model: optionalString(value.model, "input.model") }
      : {}),
    ...(value.evidenceContext === undefined
      ? {}
      : {
          evidenceContext: record(
            value.evidenceContext,
            "input.evidenceContext",
          ),
        }),
  };
}

function createFixtureToolOptions(
  evidenceContext: Record<string, unknown> | undefined,
): CompletionOptions {
  const request = evidenceContext
    ? record(evidenceContext.request, "input.evidenceContext.request")
    : {};
  const turns = Array.isArray(request.turns)
    ? request.turns.filter(
        (turn): turn is Record<string, unknown> =>
          typeof turn === "object" && turn !== null && !Array.isArray(turn),
      )
    : [];
  return {
    async executeTool(name, arguments_) {
      const args =
        typeof arguments_ === "object" &&
        arguments_ !== null &&
        !Array.isArray(arguments_)
          ? (arguments_ as Record<string, unknown>)
          : {};
      switch (name) {
        case "get_run_summary":
          return request;
        case "list_turns":
          return { turns, total: turns.length };
        case "get_turn_detail": {
          const iteration = args.iteration;
          const turn = turns.find((candidate) => candidate.iteration === iteration);
          return turn ?? { error: `Turn ${String(iteration)} not found` };
        }
        case "get_criteria_trajectory": {
          const criterionIds = new Set<string>();
          for (const turn of turns) {
            if (!Array.isArray(turn.criteriaResults)) continue;
            for (const result of turn.criteriaResults) {
              if (
                result &&
                typeof result === "object" &&
                !Array.isArray(result) &&
                typeof (result as Record<string, unknown>).criterionId ===
                  "string"
              ) {
                criterionIds.add(
                  (result as Record<string, unknown>).criterionId as string,
                );
              }
            }
          }
          return {
            criterionIds: [...criterionIds],
            trajectory: Object.fromEntries(
              [...criterionIds].map((criterionId) => [
                criterionId,
                turns.map((turn) => {
                  const results = Array.isArray(turn.criteriaResults)
                    ? turn.criteriaResults
                    : [];
                  const result = results.find(
                    (candidate) =>
                      candidate &&
                      typeof candidate === "object" &&
                      !Array.isArray(candidate) &&
                      (candidate as Record<string, unknown>).criterionId ===
                        criterionId,
                  ) as Record<string, unknown> | undefined;
                  return {
                    iteration: turn.iteration,
                    passed: result?.passed === true,
                    evaluated: result?.evaluated !== false,
                  };
                }),
              ]),
            ),
          };
        }
        case "get_atif_trajectory":
          return { error: "No ATIF trajectory is included in this curated case" };
        case "extract_snapshot":
        case "read_file":
        case "list_directory":
        case "search_files":
          return { error: "No workspace snapshot is included in this curated case" };
        case "search_insights":
          return { insights: [], total: 0 };
        case "create_insight":
        case "reference_insight":
          return { recorded: true, evaluationOnly: true };
        default:
          throw new Error(`No evaluation fixture handler for report tool '${name}'`);
      }
    },
  };
}

function composeParsedReportRequest(
  parsed: ReportInput,
  variant: string,
  defaultModel: string,
): ComposedPromptRequest {
  const prompts = resolveReportPrompts(
    {
      userPrompt: parsed.userPrompt,
      systemPrompt: parsed.systemPrompt,
    },
    parsed.requestId,
  );
  const tools = createReportTools(
    parsed.apiBaseUrl,
    parsed.requestId,
    parsed.snapshotsDir,
    parsed.reportId,
  );
  return {
    messages: [
      { role: "system", content: prompts.systemPrompt },
      { role: "user", content: prompts.userPrompt },
    ],
    model: parsed.model ?? defaultModel,
    tools: normalizeTools(tools),
    metadata: {
      adapterId: `run-report/${variant}`,
      productionSources: [
        "apps/workers/report-generator/src/report-queue-processor.ts#resolveReportPrompts",
        "apps/workers/report-generator/src/tools.ts#createReportTools",
        "packages/shared/src/report-templates/prompt.ts#REPORT_SYSTEM_PROMPT",
      ],
      fidelity: "exact",
    },
  };
}

export function composeReportRequest(
  input: unknown,
  variant: string,
  defaultModel: string,
): ComposedPromptRequest {
  if (variant === "experiment-readout") {
    const value = record(input);
    const evidence = record(value.evidence, "input.evidence");
    return {
      messages: [
        { role: "system", content: READOUT_SYSTEM_PROMPT },
        {
          role: "user",
          content: composeReadoutUserPrompt(
            evidence as unknown as Parameters<typeof composeReadoutUserPrompt>[0],
          ),
        },
      ],
      model:
        optionalString(value.model, "input.model") ?? defaultModel,
      tools: [],
      metadata: {
        adapterId: "run-report/experiment-readout",
        productionSources: [
          "apps/workers/readout/src/prompt.ts#READOUT_SYSTEM_PROMPT",
          "apps/workers/readout/src/prompt.ts#composeReadoutUserPrompt",
          "apps/workers/readout/src/prompt.ts#composeCorrectionPrompt",
          "apps/workers/readout/src/readout-generator.ts#synthesizeReadout",
        ],
        insertionPoint: "bounded JSON evidence in the user message",
        fidelity: "exact",
      },
    };
  }
  return composeParsedReportRequest(
    parseReportInput(input, variant),
    variant,
    defaultModel,
  );
}

export const reportAdapter: PromptTargetAdapter<string> = {
  family: "run-report",
  variants: ["default", "append", "override-control", "experiment-readout"],
  async run(input, variant, context) {
    if (variant === "experiment-readout") {
      const evidence = record(record(input).evidence) as unknown as ExperimentEvidence;
      let request = composeReportRequest(input, variant, context.model);
      let rawResponse = "";
      let invocationMetadata: Record<string, unknown> | undefined;
      // Mirror production's fresh, tool-free correction requests and semantic validation.
      await synthesizeReadout(evidence, async (prompt) => {
        request = { ...request, messages: [request.messages[0], { role: "user", content: prompt }] };
        const completion = await context.complete(request);
        rawResponse = completion.content;
        invocationMetadata = completion.metadata;
        return rawResponse;
      }, () => {});
      return {
        request,
        rawResponse,
        output: rawResponse.trim(),
        invocationMetadata,
      };
    }
    const parsed = parseReportInput(input, variant);
    const request = composeParsedReportRequest(parsed, variant, context.model);
    const completion = await context.complete(
      request,
      createFixtureToolOptions(parsed.evidenceContext),
    );
    return {
      request,
      rawResponse: completion.content,
      output: completion.content.trim(),
      invocationMetadata: completion.metadata,
    };
  },
};

interface ExperimentReportInput extends LinkedRunReportEvidence {
  userPrompt: string;
  systemPrompt?: ReportTemplateSystemPrompt;
  evidence: Record<string, unknown>;
  model?: string;
}

function linkedReportCoverage(value: unknown): LinkedRunReportEvidence["linkedRunReportCoverage"] {
  if (value === undefined) return;
  const counts = record(value, "input.linkedRunReportCoverage");
  function count(key: string): number {
    const n = counts[key];
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
      throw new Error(`input.linkedRunReportCoverage.${key} must be a nonnegative integer`);
    }
    return n;
  }
  return { unsampledRuns: count("unsampledRuns"), omittedTemplates: count("omittedTemplates"),
    overfullRequestWindows: count("overfullRequestWindows"), omittedKnownReports: count("omittedKnownReports"),
    truncatedReports: count("truncatedReports") };
}

function parseExperimentReportInput(
  input: unknown,
  variant: string,
): ExperimentReportInput {
  const value = record(input);
  const requestedMode = optionalString(
    value.systemPromptMode,
    "input.systemPromptMode",
  );
  const systemPromptContent = optionalString(
    value.systemPromptContent,
    "input.systemPromptContent",
  );
  const mode: ReportTemplateSystemPrompt["mode"] | undefined =
    variant === "append"
      ? "append"
      : variant === "override-control"
        ? "override"
        : requestedMode === "append" || requestedMode === "override"
          ? requestedMode
          : undefined;
  if (requestedMode && !mode) {
    throw new Error("input.systemPromptMode must be 'append' or 'override'");
  }
  if (mode && !systemPromptContent) {
    throw new Error(
      `input.systemPromptContent is required for experiment-report variant '${variant}'`,
    );
  }
  const linkedRunReportsValue = value.linkedRunReports ?? [];
  if (!Array.isArray(linkedRunReportsValue)) {
    throw new Error("input.linkedRunReports must be an array");
  }
  const linkedRunReports = linkedRunReportsValue.map((entry, index) => {
    const report = record(entry, `input.linkedRunReports[${index}]`);
    return {
      runTemplateId: requiredString(
        report.runTemplateId,
        `input.linkedRunReports[${index}].runTemplateId`,
      ),
      requestId: requiredString(
        report.requestId,
        `input.linkedRunReports[${index}].requestId`,
      ),
      runId: requiredString(
        report.runId,
        `input.linkedRunReports[${index}].runId`,
      ),
      reportId: requiredString(
        report.reportId,
        `input.linkedRunReports[${index}].reportId`,
      ),
      content: requiredString(
        report.content,
        `input.linkedRunReports[${index}].content`,
      ),
      ...(optionalBoolean(report.contentTruncated, `input.linkedRunReports[${index}].contentTruncated`)
        ? { contentTruncated: true as const } : {}),
    };
  });
  return {
    userPrompt: requiredString(value.userPrompt, "input.userPrompt"),
    evidence: record(value.evidence, "input.evidence"),
    linkedRunReports,
    linkedRunReportCoverage: linkedReportCoverage(value.linkedRunReportCoverage),
    ...(mode && systemPromptContent
      ? { systemPrompt: { mode, content: systemPromptContent } }
      : {}),
    ...(optionalString(value.model, "input.model")
      ? { model: optionalString(value.model, "input.model") }
      : {}),
  };
}

export const experimentReportAdapter: PromptTargetAdapter<string> = {
  family: "experiment-report",
  variants: ["default", "append", "override-control"],
  async run(input, variant, context) {
    const parsed = parseExperimentReportInput(input, variant);
    const prompts = composeExperimentTemplateReportPrompts({
      template: {
        userPrompt: parsed.userPrompt,
        systemPrompt: parsed.systemPrompt,
      },
      evidence: parsed.evidence as unknown as Parameters<
        typeof composeExperimentTemplateReportPrompts
      >[0]["evidence"],
      linkedRunReports: parsed.linkedRunReports,
      linkedRunReportCoverage: parsed.linkedRunReportCoverage,
    });
    const request: ComposedPromptRequest = {
      messages: [
        { role: "system", content: prompts.systemPrompt },
        { role: "user", content: prompts.userPrompt },
      ],
      model: parsed.model ?? context.model,
      tools: [],
      metadata: {
        adapterId: `experiment-report/${variant}`,
        productionSources: [
          "apps/workers/readout/src/experiment-report-generator.ts#EXPERIMENT_REPORT_SYSTEM_PROMPT",
          "apps/workers/readout/src/experiment-report-generator.ts#composeExperimentTemplateReportPrompts",
        ],
        insertionPoint:
          "template.userPrompt immediately before <scope_experiment_evidence>",
        fidelity: "exact",
      },
    };
    const completion = await context.complete(request);
    return {
      request,
      rawResponse: completion.content,
      output: completion.content.trim(),
      invocationMetadata: completion.metadata,
    };
  },
};
