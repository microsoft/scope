// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Tool } from "@github/copilot-sdk";
import { canonicalJsonSha256 } from "./canonical-json.js";
import { closeTransports, openCopilotTransport, type CopilotAnalysisTransport } from "./copilot.js";
import { interactiveReportSchema } from "./interactive-report-schema.js";
import type { InteractiveReport } from "./interactive-report.js";
import { reportAnalysisSchema, reportSynthesisSchema, type ReportSynthesis } from "./report-analysis-contract.js";
import { REPORT_ANALYSIS_PROMPT_VERSION, reportAnalysisPrompt } from "./report-analysis-prompt.js";
import { DEFAULT_ANALYSIS_TOOL_LIMITS, ReportAnalysisTools, resolveReportPointer, type AnalysisReference, type AnalysisToolName } from "./report-analysis-tools.js";
import { buildReportAnalysisFacts } from "./reporting/report-analysis-facts.js";
import { DEFAULT_MODEL, DEFAULT_REASONING_EFFORT } from "./taxonome-model.js";
import { rootScopeSchema, stepScopeSchema, toolCallScopeSchema } from "./atif/scope-extensions.js";

/** Analysis uses the exact standalone assessment model selection and default effort. */
export interface GenerateInteractiveReportOptions {
  /** Enabled at the generation boundary by default; false invokes no credentials/SDK/tools. */
  analysis?: boolean;
  model?: string;
  signal?: AbortSignal;
  /** Injectable isolated production transport boundary, not a model override or cached assessment. */
  openTransport?: typeof openCopilotTransport;
}

const hash = canonicalJsonSha256;
const escapeMarkdown = (text: string) => text.replace(/([\\`*_{}[\]()#+.!|>~-])/g, "\\$1").replaceAll("\n", " ");

/** Trusted restricted Markdown: only generated local citations; model strings are escaped. */
export function composeReportAnalysis(synthesis: ReportSynthesis): string {
  const citations = (sources: AnalysisReference[]) => sources.map(reference =>
    `[${escapeMarkdown(reference.receipt_id)}](#${encodeURIComponent(reference.receipt_id)})`).join(" ");
  const insights = synthesis.insights.map(insight => [
    `### ${escapeMarkdown(insight.title)}`, `**${insight.kind}**: ${escapeMarkdown(insight.explanation)}`,
    citations(insight.sources),
    ...insight.counterexamples.map(example => `Counterexample: ${escapeMarkdown(example.explanation)} ${citations(example.sources)}`),
    ...insight.limitations.map(limitation => `Limitation: ${escapeMarkdown(limitation)}`),
  ].join("\n\n")).join("\n\n");
  const recommendations = synthesis.recommendations.map(recommendation => [
    `### ${escapeMarkdown(recommendation.title)}`, `Recorded friction: ${escapeMarkdown(recommendation.recorded_friction)}`,
    `Proposed change: ${escapeMarkdown(recommendation.proposed_change)}`,
    `Proposed priority: ${recommendation.priority}. Benefit hypothesis: ${escapeMarkdown(recommendation.expected_benefit_hypothesis)}`,
    `Validation exercise: ${escapeMarkdown(recommendation.validation_exercise)}`,
    `Supporting insights: ${recommendation.insight_ids.map(escapeMarkdown).join(", ")}. ${citations(recommendation.sources)}`,
  ].join("\n\n")).join("\n\n");
  const references = [...synthesis.insights.flatMap(insight =>
    [...insight.sources, ...insight.counterexamples.flatMap(example => example.sources)]),
  ...synthesis.recommendations.flatMap(recommendation => recommendation.sources)];
  const citationIndex = [...new Set(references.map(reference => reference.receipt_id))].map(id => {
    const locations = [...new Set(references.filter(reference => reference.receipt_id === id).map(reference =>
      `${reference.dataset}${reference.member_id ? ` / ${encodeURIComponent(reference.member_id)}` : ""}; ` +
      `URI-encoded JSON Pointer: ${encodeURIComponent(reference.pointer)}; SHA-256: ${reference.sha256}`))];
    return `#### ${escapeMarkdown(id)}\n\n${locations.join("\n\n")}`;
  }).join("\n\n");
  return `## Analysis & insights\n\n${insights}\n\n## Product-surface improvements\n\n${recommendations}\n\n### Citation index\n\n${citationIndex}\n`;
}

function referenceSurfaces(reference: AnalysisReference, report: InteractiveReport): string[] {
  let memberId = reference.member_id;
  if (reference.dataset === "report") {
    const member = /^\/members\/(\d+)(?:\/|$)/u.exec(reference.pointer);
    const evaluation = /^\/evaluations\/(\d+)(?:\/|$)/u.exec(reference.pointer);
    const fact = /^\/analysis_facts\/facts\/(\d+)(?:\/|$)/u.exec(reference.pointer);
    if (fact) return [report.analysis_facts!.facts[Number(fact[1])]?.surface_id ?? ""];
    // These records carry their original profile owner; nested baselines are
    // owned by the baseline itself, not the comparison that contains them.
    const owned = /^(\/(?:profiles|comparisons|summaries)\/\d+|\/imported_results\/runs\/\d+|\/run_metrics\/(?:samples|summaries)\/\d+)(\/baseline)?(?:\/|$)/u.exec(reference.pointer);
    if (owned) {
      const record = resolveReportPointer(report, owned[1]! + (owned[2] ?? ""));
      if (record && typeof record === "object") {
        const owner = owned[1]!.startsWith("/profiles/") ? ("id" in record ? record.id : undefined)
          : owned[1]!.startsWith("/imported_results/") ? ("profileId" in record ? record.profileId : undefined)
            : "profile_id" in record ? record.profile_id : undefined;
        return report.analysis_facts!.surfaces.filter(surface =>
          typeof owner === "string" && surface.profile_ids.includes(owner)).map(surface => surface.id);
      }
    }
    memberId = member ? report.members[Number(member[1])]?.id
      : evaluation ? report.evaluations[Number(evaluation[1])]?.member_id : undefined;
  }
  const member = report.members.find(member => member.id === memberId);
  return report.analysis_facts!.surfaces.filter(surface => member && surface.profile_ids.includes(member.run.profile.id)).map(surface => surface.id);
}

/** Pointer ancestry uses segment boundaries, not textual prefix coincidence. */
function containsPointer(parent: string, child: string): boolean {
  return parent === child || parent === "" || child.startsWith(`${parent}/`);
}

/** Raw inputs and isolated fact fields do not contain the computed fact contract. */
function referenceCoversFact(reference: AnalysisReference, factIndex: number): boolean {
  if (reference.dataset !== "report") return false;
  const factPointer = `/analysis_facts/facts/${factIndex}`;
  return containsPointer(reference.pointer, factPointer);
}

/** Cancellation remains effective even if an injected transport ignores its signal. */
async function withAnalysisSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Structural validity is necessary, not a guarantee of semantic prose truth. */
export function validateReportSynthesis(raw: unknown, tools: ReportAnalysisTools): ReportSynthesis {
  const synthesis = reportSynthesisSchema.parse(raw);
  const { report } = tools;
  const facts = report.analysis_facts!;
  const ids = [...synthesis.insights.map(item => item.id), ...synthesis.recommendations.map(item => item.id)];
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate analysis identity");
  for (const [itemIndex, insight] of synthesis.insights.entries()) {
    if (insight.surface_ids.some(id => !facts.surfaces.some(surface => surface.id === id)) ||
      insight.fact_ids.some(id => !facts.facts.some(fact => fact.id === id && insight.surface_ids.includes(fact.surface_id)))) {
      throw new Error("Insight surface/fact is outside the frozen scope");
    }
    if (insight.kind === "fact" && !insight.fact_ids.length) throw new Error("Factual insights require software fact references");
    insight.sources.forEach((reference, sourceIndex) => tools.validateReference(reference, {
      section: "insights", item_index: itemIndex, source_index: sourceIndex,
    }));
    insight.counterexamples.forEach((example, counterexampleIndex) => example.sources.forEach((reference, sourceIndex) =>
      tools.validateReference(reference, {
        section: "insights", item_index: itemIndex, source_index: sourceIndex, counterexample_index: counterexampleIndex,
      })));
    for (const factId of insight.fact_ids) {
      const factIndex = facts.facts.findIndex(fact => fact.id === factId);
      if (!insight.sources.some(reference => referenceCoversFact(reference, factIndex))) {
        throw new Error("Insight fact is not covered by its cited successful retrievals");
      }
    }
    if (!insight.sources.some(reference => referenceSurfaces(reference, report).some(id => insight.surface_ids.includes(id)))) {
      throw new Error("Insight has no source associated with its recorded surface");
    }
  }
  for (const [itemIndex, recommendation] of synthesis.recommendations.entries()) {
    if (!facts.surfaces.some(surface => surface.id === recommendation.surface_id) ||
      recommendation.insight_ids.some(id => !synthesis.insights.some(insight =>
        insight.id === id && insight.surface_ids.includes(recommendation.surface_id)))) {
      throw new Error("Recommendation must link existing insights for the same recorded surface");
    }
    recommendation.sources.forEach((reference, sourceIndex) => tools.validateReference(reference, {
      section: "recommendations", item_index: itemIndex, source_index: sourceIndex,
    }));
    if (!recommendation.sources.some(reference => referenceSurfaces(reference, report).includes(recommendation.surface_id))) {
      throw new Error("Recommendation friction has no source for its recorded surface");
    }
  }
  const narrative = [
    ...synthesis.insights.flatMap(insight => [insight.title, insight.explanation, ...insight.limitations,
      ...insight.counterexamples.map(example => example.explanation)]),
    ...synthesis.recommendations.flatMap(recommendation => [recommendation.title, recommendation.recorded_friction,
      recommendation.proposed_change, recommendation.expected_benefit_hypothesis, recommendation.validation_exercise]),
  ];
  if (narrative.some(text => /\b\d+(?:[.,]\d+)?\s*(?:%|(?:percent(?:age)?(?:[-\s]+points?)?|tokens|seconds|turns|attempts|trajectories)\b)/i.test(text))) {
    throw new Error("Measured numeric prose is not permitted; reference verified software fact_ids");
  }
  return synthesis;
}

/** Validates exact input version/identity and all owned normalized extension contracts before inference. */
function validateInput(report: InteractiveReport) {
  interactiveReportSchema.parse(report);
  if (new Set(report.members.map(member => member.id)).size !== report.members.length) throw new Error("Duplicate report member identity");
  for (const member of report.members) {
    if ((member.input_state === "available") !== Boolean(member.evidence)) throw new Error("ATIF availability conflicts with member state");
    if (!member.evidence) continue;
    if (!member.identity || hash(member.evidence) !== member.identity.sha256) throw new Error("ATIF identity/hash mismatch");
    const scope = member.evidence.extra?.scope;
    if (scope) rootScopeSchema.parse(scope);
    for (const step of member.evidence.steps) {
      if (step.extra?.scope) stepScopeSchema.parse(step.extra.scope);
      for (const call of step.tool_calls ?? []) if (call.extra?.scope) toolCallScopeSchema.parse(call.extra.scope);
    }
  }
}

/** Actual async report-generation boundary. Building/previewing existing JSON never calls this. */
export async function generateInteractiveReport(
  measured: InteractiveReport, options: GenerateInteractiveReportOptions = {},
): Promise<{ report: InteractiveReport; json: string; inputJson: string }> {
  options.signal?.throwIfAborted();
  if (measured.analysis) throw new Error("Generate from the original deterministic input, not an already enriched report");
  validateInput(measured);
  // Detach before freezing so caller-owned records cannot change under inference.
  const input: InteractiveReport = JSON.parse(JSON.stringify(measured)) as InteractiveReport;
  input.analysis_facts = buildReportAnalysisFacts(input);
  const inputJson = JSON.stringify(input);
  if (Buffer.byteLength(inputJson) > 128 * 1024 * 1024) throw new Error("Complete frozen report exceeds 128 MiB");
  if (options.analysis === false) return { report: input, json: inputJson, inputJson };
  const pending: unknown[] = [input];
  while (pending.length) {
    const value = pending.pop();
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      for (const child of Object.values(value)) pending.push(child);
      Object.freeze(value);
    }
  }
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const tools = new ReportAnalysisTools(input, DEFAULT_ANALYSIS_TOOL_LIMITS, signal);
  const prompt = reportAnalysisPrompt(input, tools.inputHash);
  const model = options.model ?? DEFAULT_MODEL;
  const configuration = configurationDigest(model, prompt);
  const started = new Date().toISOString();
  const timeout = setTimeout(() => controller.abort(new Error("Analysis overall generation deadline exceeded")), 180_000);
  let transport: CopilotAnalysisTransport | undefined;
  let primary: unknown;
  let output: InteractiveReport | undefined;
  try {
    // Same credential/catalog/isolation machinery and effort as behavioral assessments; no retries.
    transport = await (options.openTransport ?? openCopilotTransport)(model, undefined, { signal });
    signal.throwIfAborted();
    const sdkTools: Tool[] = prompt.tools.map(tool => ({
      ...tool,
      handler: async (args: unknown) => {
        try {
          const result = await tools.invoke(tool.name as AnalysisToolName, args);
          if (result.status === "error" || ("fatal" in result && result.fatal === true)) {
            const error = new Error(result.message ?? "Fatal analysis evidence failure");
            controller.abort(error);
            throw error;
          }
          return JSON.stringify(result);
        } catch (error) {
          controller.abort(error);
          throw error;
        }
      },
    }));
    const completion = await withAnalysisSignal(transport.analyze(prompt.system, prompt.user, sdkTools, signal), signal);
    signal.throwIfAborted();
    if (tools.ledger.some(receipt => receipt.status === "error")) throw new Error("Analysis evidence worker failed");
    const resolved = [...new Set((completion.usages ?? []).flatMap(usage => typeof usage.model === "string" ? [usage.model] : []))];
    if (model !== "auto" && resolved.some(identity => identity !== model)) throw new Error("Analysis resolved model does not match the assessment configuration");
    if (JSON.stringify(input) !== inputJson) throw new Error("Frozen analysis input changed during inference");
    if (Buffer.byteLength(completion.content) > 128 * 1024) throw new Error("Analysis synthesis exceeds output budget");
    const raw: unknown = JSON.parse(completion.content);
    const synthesis = validateReportSynthesis(raw, tools);
    const analysis = reportAnalysisSchema.parse({
      version: "taxonome/report-analysis/v1", synthesis, markdown: composeReportAnalysis(synthesis),
      provenance: {
        input_sha256: tools.inputHash, source_hashes: tools.sourceHashes,
        report_schema_sha256: hash(prompt.schemas.report), atif_schema_sha256: hash([prompt.schemas.atif, prompt.schemas.scope_extensions]),
        prompt_version: REPORT_ANALYSIS_PROMPT_VERSION, prompt_sha256: hash([prompt.system, prompt.user, prompt.tools]),
        output_schema_sha256: hash(prompt.outputSchema), configuration_sha256: configuration,
        requested_model: model, resolved_models: resolved,
        reasoning_effort: DEFAULT_REASONING_EFFORT, started_at: started, finished_at: new Date().toISOString(),
        scope: analysisScope(input),
        usage: completion.usages?.length ? completion.usages : null,
        model_attempts: completion.modelAttempts ?? 1, retrievals: tools.ledger,
      },
    });
    output = { ...input, analysis };
    if (Buffer.byteLength(JSON.stringify(output)) > 128 * 1024 * 1024) throw new Error("Enriched report exceeds 128 MiB");
  } catch (error) {
    primary = error;
  }
  try {
    // Keep cancellation/deadline live through cleanup and retain cleanup failures
    // alongside the original operation failure.
    await closeTransports(transport ? [{
      close: async () => {
        // A failed operation still gets a bounded cleanup attempt, rather than
        // immediately racing an already-aborted operation signal.
        const cleanupSignal = primary === undefined ? signal : AbortSignal.timeout(10_000);
        let closing: Promise<void>;
        try {
          closing = transport!.close();
        } catch (error) {
          closing = Promise.reject(error);
        }
        const closed = await Promise.allSettled([withAnalysisSignal(closing, cleanupSignal)]);
        const errors = closed.flatMap(result => result.status === "rejected" ? [result.reason as unknown] : []);
        if (signal.aborted && primary === undefined && !errors.includes(signal.reason)) errors.unshift(signal.reason);
        if (errors.length === 1) throw errors[0];
        if (errors.length) throw new AggregateError(errors, "Analysis cancellation/cleanup failed");
      },
    }] : [], primary);
    signal.throwIfAborted();
  } finally {
    clearTimeout(timeout);
  }
  if (!output) throw new Error("Analysis did not produce both validated sections");
  return { report: output, json: JSON.stringify(output), inputJson };
}

function configurationDigest(model: string, prompt: ReturnType<typeof reportAnalysisPrompt>) {
  return hash([model, DEFAULT_REASONING_EFFORT, REPORT_ANALYSIS_PROMPT_VERSION, prompt.system, prompt.user, prompt.tools,
    prompt.schemas, prompt.outputSchema, DEFAULT_ANALYSIS_TOOL_LIMITS, "@jsonpath-tools/jsonpath@1.0.0",
    { model_attempts: 16, tokens: 200_000, timeout_ms: 180_000 }]);
}

function analysisScope(input: InteractiveReport) {
  return {
    grouping: "product-surface-pooled" as const, baseline_profile_id: input.baseline_profile_id,
    scenario_ids: input.scenarios.map(scenario => scenario.id), member_ids: input.members.map(member => member.id),
    fact_version: input.analysis_facts!.version,
    completion_horizons: input.analysis_facts!.facts.filter(fact => fact.key === "common_horizon"),
  };
}

/** Await bounded, model-free saved retrieval replay before presenting commentary. */
export async function validateExistingReportAnalysis(report: InteractiveReport): Promise<void> {
  if (!report.analysis) return;
  const { analysis, ...input } = report;
  const parsed = reportAnalysisSchema.parse(analysis);
  const tools = new ReportAnalysisTools(input);
  const prompt = reportAnalysisPrompt(input, tools.inputHash);
  if (parsed.provenance.input_sha256 !== tools.inputHash ||
    hash(parsed.provenance.source_hashes) !== hash(tools.sourceHashes) ||
    parsed.provenance.configuration_sha256 !== configurationDigest(parsed.provenance.requested_model, prompt) ||
    parsed.provenance.report_schema_sha256 !== hash(prompt.schemas.report) ||
    parsed.provenance.atif_schema_sha256 !== hash([prompt.schemas.atif, prompt.schemas.scope_extensions]) ||
    parsed.provenance.prompt_version !== REPORT_ANALYSIS_PROMPT_VERSION ||
    parsed.provenance.prompt_sha256 !== hash([prompt.system, prompt.user, prompt.tools]) ||
    parsed.provenance.output_schema_sha256 !== hash(prompt.outputSchema) ||
    parsed.provenance.reasoning_effort !== DEFAULT_REASONING_EFFORT ||
    (parsed.provenance.requested_model !== "auto" && parsed.provenance.resolved_models.some(model => model !== parsed.provenance.requested_model)) ||
    hash(parsed.provenance.scope) !== hash(analysisScope(input)) ||
    parsed.provenance.finished_at < parsed.provenance.started_at ||
    parsed.markdown !== composeReportAnalysis(parsed.synthesis)) throw new Error("Stale or modified report analysis; regenerate from the deterministic input");
  if (new Set(parsed.provenance.retrievals.map(receipt => receipt.id)).size !== parsed.provenance.retrievals.length) throw new Error("Duplicate analysis retrieval identity");
  for (const receipt of parsed.provenance.retrievals) {
    if (receipt.request_sha256 !== hash([receipt.tool, receipt.request]) ||
      ![tools.inputHash, ...Object.values(tools.sourceHashes)].includes(receipt.source_sha256)) throw new Error("Modified analysis retrieval provenance");
  }
  await tools.validateRetrievals(parsed.provenance.retrievals);
  tools.ledger.push(...parsed.provenance.retrievals);
  validateReportSynthesis(parsed.synthesis, tools);
  for (const fact of input.analysis_facts?.facts ?? []) for (const pointer of fact.source_pointers) {
    resolveReportPointer(input, pointer);
  }
}

export { reportAnalysisPrompt, reportSynthesisSchema };
