// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { isDeepStrictEqual } from "node:util";
import { ingestAtif, type AtifSourceMapping } from "./atif/index.js";
import { loadAtifInputs, type AtifInputOrigin } from "./archive.js";
import { loadBytes } from "./input.js";
import { createInputIdentity } from "./input-identity.js";
import {
  buildReadoutV2, loadReadoutCollection, loadReadoutInputs, readoutMarkdownV2,
  taxonomyRunResultSchema, type ReadoutInput, type ReadoutRunV2,
  taxonomyReportSchema,
} from "./readout-v2.js";
import { validateScopeAtif } from "./scope-atif.js";
import { loadTaxonomy, type NormalizedTaxonomy, type TaxonomyLoadOptions } from "./taxonomy.js";
import { normalizePinnedTaxonomy } from "./pinned-taxonomy.js";
import type { HandlerRegistry } from "./handlers.js";
import type { TaxonomyRevisionDocument, TaxonomyElementRevisionDocument } from "shared";

/** Explicit in-memory safety limits, not a large-population memory guarantee. */
export const REPORT_LIMITS = Object.freeze({
  members: 250_000,
  retainedBytes: 128 * 1024 * 1024,
  jsonBytes: 64 * 1024 * 1024,
  markdownBytes: 256 * 1024,
  resourceBytes: 32 * 1024 * 1024,
});

/** Exact selected member. Non-success members contain no fabricated assessments. */
export interface TaxonomyReportMember {
  requestId: string;
  run: ReadoutRunV2["run"];
  state: "completed" | "runtime-failure" | "missing" | "not-evaluable";
  result?: unknown;
  /** Exact stored evaluation JSON/gzip resource; mutually exclusive with caller-supplied result. */
  resultSource?: string;
  trajectories?: readonly string[];
  /** Original selected-source identity, independent of trajectory transport URLs. */
  origin?: AtifInputOrigin;
  error?: string;
  reason?: "no-atif";
}

/** One pipeline for CLI collections and exact-vector integrations; never evaluates. */
export interface TaxonomyReportOptions {
  taxonomy: NormalizedTaxonomy | { source: string; options: TaxonomyLoadOptions } | {
    revision: TaxonomyRevisionDocument;
    elements: readonly TaxonomyElementRevisionDocument[];
    handlers: HandlerRegistry;
  };
  members?: readonly TaxonomyReportMember[];
  results?: readonly string[];
  inputs?: readonly string[];
  signal?: AbortSignal;
  /** Private storage transport only; returns original bytes, not normalized evidence. */
  readResource?: (location: string, signal?: AbortSignal) => Promise<Buffer>;
}

/** Merge the same exact-turn documents for both evaluation and report validation. */
export function mergeAtifDocuments(values: readonly unknown[]): unknown {
  if (!values.length) throw new Error("At least one ATIF document is required");
  if (values.length === 1) return values[0];
  const documents = values.map(value => {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        !("steps" in value) || !Array.isArray(value.steps)) {
      throw new Error("ATIF artifact must be a JSON object with steps");
    }
    return value;
  });
  return { ...structuredClone(documents[0]), steps: documents.flatMap(document => document.steps) };
}

/** Keep the established merged value/hash, but map each step back to its actual turn. */
function ingestReportTurns(documents: readonly unknown[], locations: readonly string[]) {
  if (documents.length === 1) return ingestAtif(documents[0], { file: locations[0] });
  const merged = mergeAtifDocuments(documents);
  const mappings: AtifSourceMapping[] = [];
  let offset = 0;
  for (const [index, document] of documents.entries()) {
    if (!document || typeof document !== "object" || !("steps" in document) || !Array.isArray(document.steps)) {
      throw new Error("ATIF artifact must be a JSON object with steps");
    }
    for (let step = 0; step < document.steps.length; step++) {
      mappings.push({ normalized_prefix: `$.steps[${offset++}]`, original_prefix: `$.steps[${step}]`,
        source: { file: locations[index] } });
    }
  }
  return ingestAtif(merged, { file: locations[0] }, mappings);
}

/** Shared exact-source loading; complete reports also retain available unassessed evidence. */
export async function prepareTaxonomyReportSources(options: TaxonomyReportOptions, retainUnassessedInputs = false) {
  options.signal?.throwIfAborted();
  const taxonomy = "source" in options.taxonomy
    ? await loadTaxonomy(options.taxonomy.source, { ...options.taxonomy.options, signal: options.signal })
    : "revision" in options.taxonomy
      ? normalizePinnedTaxonomy(options.taxonomy.revision, options.taxonomy.elements, options.taxonomy.handlers)
      : options.taxonomy;
  if (options.members && (options.results || options.inputs)) throw new Error("Select exact members or CLI collections, not both");
  let retained = 0;
  const retain = (bytes: number) => {
    retained += bytes;
    if (retained > REPORT_LIMITS.retainedBytes) throw new Error("Report exceeds the retained input byte limit");
  };
  let values: unknown[];
  let inputs: ReadoutInput[];
  if (options.members) {
    if (options.members.length > REPORT_LIMITS.members) throw new Error("Report exceeds the in-memory member limit");
    values = [];
    inputs = [];
    const pairs = new Set<string>();
    for (const member of options.members) {
      options.signal?.throwIfAborted();
      const key = JSON.stringify([member.requestId, member.run.id]);
      if (pairs.has(key)) throw new Error("Duplicate exact report member");
      pairs.add(key);
      if (member.state !== "completed") {
        values.push({ schema_version: "scope/taxonome-member-outcome/v1", request_id: member.requestId,
          run: member.run, state: member.state, ...(member.error ? { error: member.error } : {}),
          ...(member.reason ? { reason: member.reason } : {}) });
        if (!retainUnassessedInputs || !member.trajectories?.length) continue;
      }
      if (member.resultSource && member.result !== undefined) throw new Error("Select report result data or a resource, not both");
      const loadedResults = member.state !== "completed" ? [] : member.resultSource
        ? await loadReadoutCollection([member.resultSource], process.cwd(), options.signal) : [member.result];
      if (member.state === "completed" && loadedResults.length !== 1) throw new Error("Exact report member must have one evaluation result");
      const result = loadedResults.length ? taxonomyRunResultSchema.parse(loadedResults[0]) : undefined;
      if (result && !isDeepStrictEqual(result.run, member.run)) throw new Error("Report result member identity mismatch");
      const metadata = result?.metadata as { requestId?: unknown; runId?: unknown } | undefined;
      if ((metadata?.requestId !== undefined && metadata.requestId !== member.requestId) ||
          (metadata?.runId !== undefined && metadata.runId !== member.run.id)) {
        throw new Error("Report result exact member metadata mismatch");
      }
      if (result) retain(Buffer.byteLength(JSON.stringify(result)));
      if (!member.trajectories?.length) throw new Error("Completed report member has no exact trajectory references");
      let evidence: ReadoutInput;
      if (!options.readResource && member.trajectories.length === 1) {
        const loaded = await loadAtifInputs(member.trajectories[0], taxonomy, {
          maxCompressedBytes: REPORT_LIMITS.resourceBytes,
          maxRetainedBytes: REPORT_LIMITS.resourceBytes,
        }, { signal: options.signal });
        if (loaded.length !== 1 || loaded[0].error || !loaded[0].atif) {
          throw loaded[0]?.error ?? new Error("Exact report trajectory must have one valid root");
        }
        if ((loaded[0].requestId && loaded[0].requestId !== member.requestId) ||
            (loaded[0].runId && loaded[0].runId !== member.run.id)) {
          throw new Error("Report trajectory exact member identity mismatch");
        }
        evidence = { atif: loaded[0].atif, atif_provenance: loaded[0].provenance,
          source: member.trajectories[0], context: { requestId: member.requestId, runId: member.run.id,
            ...(loaded[0].inputKind === "archive" ? { archiveRoot: loaded[0].root } : {}) } };
      } else {
        const documents: unknown[] = [];
        for (const location of member.trajectories) {
          const bytes = options.readResource ? await options.readResource(location, options.signal)
            : await loadBytes(location, { maxBytes: REPORT_LIMITS.resourceBytes, signal: options.signal });
          if (bytes.length > REPORT_LIMITS.resourceBytes) throw new Error("Report trajectory exceeds the resource byte limit");
          retain(bytes.length);
          const document: unknown = JSON.parse(bytes.toString("utf8"));
          documents.push(document);
        }
        const loaded = ingestReportTurns(documents, member.trajectories);
        validateScopeAtif(loaded.atif, taxonomy, loaded.provenance);
        evidence = { atif: loaded.atif, atif_provenance: loaded.provenance,
          source: member.trajectories.join(","), context: { requestId: member.requestId, runId: member.run.id } };
      }
      const intrinsic = evidence.atif.extra?.scope?.run;
      if ((intrinsic?.request_id && intrinsic.request_id !== member.requestId) ||
          (intrinsic?.id && intrinsic.id !== member.run.id)) {
        throw new Error("Report trajectory exact member identity mismatch");
      }
      retain(Buffer.byteLength(JSON.stringify(evidence.atif)));
      evidence.origin = member.origin;
      evidence.identity = createInputIdentity(evidence.atif, evidence.context);
      inputs.push(evidence);
      if (result) values.push(result);
    }
  } else {
    values = await loadReadoutCollection(options.results ?? [], process.cwd(), options.signal);
    if (values.length > REPORT_LIMITS.members) throw new Error("Report exceeds the in-memory member limit");
    inputs = await loadReadoutInputs(options.inputs ?? [], taxonomy, process.cwd(), options.signal);
    retain(Buffer.byteLength(JSON.stringify(values)));
    for (const input of inputs) if (input.kind !== "invalid") retain(Buffer.byteLength(JSON.stringify(input.atif)));
  }
  options.signal?.throwIfAborted();
  return { taxonomy, values, inputs };
}

/** Loads, revalidates and aggregates existing results, with deterministic JSON/Markdown. */
export async function generateTaxonomyReport(options: TaxonomyReportOptions) {
  const { taxonomy, values, inputs } = await prepareTaxonomyReportSources(options);
  const report = buildReadoutV2(values, taxonomy, inputs);
  taxonomyReportSchema.parse(report);
  const json = JSON.stringify(report);
  if (Buffer.byteLength(json) > REPORT_LIMITS.jsonBytes) throw new Error("Report JSON exceeds the output byte limit");
  const markdown = readoutMarkdownV2(report);
  if (Buffer.byteLength(markdown) > REPORT_LIMITS.markdownBytes) throw new Error("Report Markdown exceeds the output byte limit");
  return { report, json, markdown };
}
