// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { AtifIngestionError, ingestAtif, type AtifSourceMapping } from "./atif/index.js";
import { loadAtifInputs, stitchAtifParts, type AtifInputOrigin } from "./archive.js";
import { loadBytes } from "./input.js";
import { createInputIdentity } from "./input-identity.js";
import { canonicalJsonSha256 } from "./canonical-json.js";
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
  /** Render bounded Markdown as well as JSON; defaults to true for two-artifact integrations. */
  markdown?: boolean;
  /** Private storage transport only; returns original bytes, not normalized evidence. */
  readResource?: (location: string, signal?: AbortSignal) => Promise<Buffer>;
}

/** Merge loose ATIF documents without inventing request metadata. */
export function mergeAtifDocuments(documents: readonly unknown[]) {
  return ingestReportTurns(documents, []).atif;
}

/** Ingest each turn before stitching so an invalid iteration cannot be hidden by renumbering. */
function ingestReportTurns(documents: readonly unknown[], locations: readonly string[]) {
  if (!documents.length) throw new Error("At least one ATIF document is required");
  if (documents.length === 1) return ingestAtif(documents[0], { file: locations[0] });
  const parts = documents.map((doc, i) => ({ iteration: i + 1, ...ingestAtif(doc, { file: locations[i] }) }));
  const first = parts[0].atif;
  const merged = stitchAtifParts(parts, [], parts[0].provenance.source);
  const result = ingestAtif({ ...first, steps: merged.steps, extra: { ...first.extra, scope: {
    ...first.extra?.scope, schema_version: "scope.atif-extension.v1", available_sources: merged.availableSources,
    trajectory_state: merged.state,
  } } }, parts[0].provenance.source, merged.mappings);
  result.provenance.components = merged.components;
  return result;
}

/** Re-open pre-stitch results only when their original normalized input matches exactly. */
function legacyReportTurns(documents: readonly unknown[], locations: readonly string[], expectedHash: string) {
  const parts = documents.map((raw, i) => ingestAtif(raw, { file: locations[i] }));
  const mappings: AtifSourceMapping[] = [];
  const steps = parts.flatMap(({ atif, provenance }) => atif.steps.map((step, i) => {
    mappings.push({ normalized_prefix: `$.steps[${mappings.length}]`,
      original_prefix: `${provenance.container_prefix}.steps[${i}]`, source: provenance.source });
    return step;
  }));
  const result = ingestAtif({ ...parts[0].atif, steps }, { file: locations[0] }, mappings);
  if (createInputIdentity(result.atif).sha256 !== expectedHash) throw new Error("Stored ATIF input hash mismatch");
  return result;
}

const sourceSchema = z.object({ file: z.string().optional(), archive_entry: z.string().optional(),
  jsonl_line: z.number().int().positive().optional(), json_path_prefix: z.string().optional(), label: z.string().optional() });
const version = z.enum(["ATIF-v1.6", "ATIF-v1.7", "ATIF-v1.8"]);
const component = z.object({ source: sourceSchema, source_version: version,
  upcasters: z.array(z.object({ name: z.enum(["v1.6-to-v1.7", "v1.7-to-v1.8"]), source_version: version, target_version: version })) });
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const wholeRunInput = z.object({ sha256: digest, provenanceSha256: digest, atif: z.unknown(),
  provenance: component.extend({ container_prefix: z.string(), components: z.array(component).optional(),
    mappings: z.array(z.object({ normalized_prefix: z.string(), original_prefix: z.string(), source: sourceSchema.optional(),
      generated_by: z.string().optional(), mode: z.enum(["prefix", "anchor"]).optional() })) }) });

/** A malformed multi-turn container, as opposed to a storage or generation failure. */
class InvalidReportTrajectory extends Error {}

/** Optional evidence can be unavailable without invalidating the rest of the selection. */
function invalidMemberInput(member: TaxonomyReportMember, error: unknown): ReadoutInput {
  if (member.state === "completed" ||
      !(error instanceof AtifIngestionError || error instanceof InvalidReportTrajectory || error instanceof SyntaxError)) throw error;
  return { kind: "invalid", root: member.run.id, requestId: member.requestId, runId: member.run.id,
    source: `Scope exact member ${JSON.stringify([member.requestId, member.run.id])}`, origin: member.origin,
    error: error instanceof SyntaxError ? "Invalid trajectory JSON" : error.message,
    ...(error instanceof AtifIngestionError && { atif_diagnostic: error.diagnostic }) };
}

/** Shared exact-source loading; complete reports also retain available unassessed evidence.
 * @param retainedMetadataBytes Serialized caller metadata already retained by the report, in bytes; defaults to zero.
 */
export async function prepareTaxonomyReportSources(
  options: TaxonomyReportOptions, retainUnassessedInputs = false, retainedMetadataBytes = 0,
) {
  options.signal?.throwIfAborted();
  const taxonomy = "source" in options.taxonomy
    ? await loadTaxonomy(options.taxonomy.source, { ...options.taxonomy.options, signal: options.signal })
    : "revision" in options.taxonomy
      ? normalizePinnedTaxonomy(options.taxonomy.revision, options.taxonomy.elements, options.taxonomy.handlers)
      : options.taxonomy;
  if (options.members && (options.results || options.inputs)) throw new Error("Select exact members or CLI collections, not both");
  let retained = retainedMetadataBytes;
  const retain = (bytes: number) => {
    retained += bytes;
    if (retained > REPORT_LIMITS.retainedBytes) throw new Error("Report exceeds the retained input byte limit");
  };
  retain(0);
  const retainValue = (value: unknown) => retain(Buffer.byteLength(JSON.stringify(value)));
  let values: unknown[];
  let inputs: ReadoutInput[];
  if (options.members) {
    if (options.members.length > REPORT_LIMITS.members) throw new Error("Report exceeds the in-memory member limit");
    values = [];
    inputs = [];
    // Both available evidence and member-local diagnostics count against the same retention budget.
    const appendInput = (input: ReadoutInput) => {
      retainValue(input);
      inputs.push(input);
    };
    const pairs = new Set<string>();
    memberLoop: for (const member of options.members) {
      options.signal?.throwIfAborted();
      retainValue(member);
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
        ? await loadReadoutCollection([member.resultSource], process.cwd(), options.signal, retainValue) : [member.result];
      if (member.state === "completed" && loadedResults.length !== 1) throw new Error("Exact report member must have one evaluation result");
      const result = loadedResults.length ? taxonomyRunResultSchema.parse(loadedResults[0]) : undefined;
      if (result && !isDeepStrictEqual(result.run, member.run)) throw new Error("Report result member identity mismatch");
      const metadata = result?.metadata as { requestId?: unknown; runId?: unknown; wholeRunInput?: unknown } | undefined;
      if ((metadata?.requestId !== undefined && metadata.requestId !== member.requestId) ||
          (metadata?.runId !== undefined && metadata.runId !== member.run.id)) {
        throw new Error("Report result exact member metadata mismatch");
      }
      let evidence: ReadoutInput;
      if (metadata?.wholeRunInput !== undefined) {
        const saved = wholeRunInput.parse(metadata.wholeRunInput);
        const { atif } = ingestAtif(saved.atif);
        if (createInputIdentity(atif).sha256 !== saved.sha256) throw new Error("Stored ATIF input hash mismatch");
        if (canonicalJsonSha256(saved.provenance) !== saved.provenanceSha256) throw new Error("Stored ATIF source map hash mismatch");
        validateScopeAtif(atif, taxonomy, saved.provenance);
        evidence = { atif, atif_provenance: saved.provenance, source: `sha256:${saved.sha256}`,
          context: { requestId: member.requestId, runId: member.run.id } };
      } else if (!member.trajectories?.length) {
        throw new Error("Completed report member has no exact trajectory references");
      } else if (!options.readResource && member.trajectories.length === 1) {
        const loaded = await loadAtifInputs(member.trajectories[0], taxonomy, {
          maxCompressedBytes: REPORT_LIMITS.resourceBytes,
          maxRetainedBytes: REPORT_LIMITS.resourceBytes,
        }, { signal: options.signal }).catch((error: unknown) => {
          // Only the loader's typed ATIF diagnostic is member-local; I/O and archive limits stay fatal.
          if (!(error instanceof AtifIngestionError)) throw error;
          appendInput(invalidMemberInput(member, error));
          return undefined;
        });
        if (!loaded) continue;
        if (loaded.length !== 1 || loaded[0].error || !loaded[0].atif) {
          appendInput(invalidMemberInput(member, loaded[0]?.error ?? new InvalidReportTrajectory("Exact report trajectory must have one valid root")));
          continue;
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
          let document: unknown;
          let turn: ReturnType<typeof ingestAtif>;
          try {
            document = JSON.parse(bytes.toString("utf8"));
            turn = ingestAtif(document, { file: location });
          } catch (error) {
            appendInput(invalidMemberInput(member, error));
            continue memberLoop;
          }
          const intrinsic = turn.atif.extra?.scope?.run;
          if ((intrinsic?.request_id && intrinsic.request_id !== member.requestId) ||
              (intrinsic?.id && intrinsic.id !== member.run.id)) {
            throw new Error("Report trajectory exact member identity mismatch");
          }
          documents.push(document);
        }
        let loaded: ReturnType<typeof ingestReportTurns>;
        try {
          loaded = ingestReportTurns(documents, member.trajectories);
          const expected = result?.results[0]?.input.sha256;
          if (documents.length > 1 && expected && expected !== createInputIdentity(loaded.atif).sha256) {
            loaded = legacyReportTurns(documents, member.trajectories, expected);
          }
          validateScopeAtif(loaded.atif, taxonomy, loaded.provenance);
        } catch (error) {
          appendInput(invalidMemberInput(member, error));
          continue;
        }
        evidence = { atif: loaded.atif, atif_provenance: loaded.provenance,
          source: member.trajectories.join(","), context: { requestId: member.requestId, runId: member.run.id } };
      }
      const intrinsic = evidence.atif.extra?.scope?.run;
      if ((intrinsic?.request_id && intrinsic.request_id !== member.requestId) ||
          (intrinsic?.id && intrinsic.id !== member.run.id)) {
        throw new Error("Report trajectory exact member identity mismatch");
      }
      evidence.origin = member.origin;
      evidence.identity = createInputIdentity(evidence.atif, evidence.context);
      appendInput(evidence);
      if (result) {
        const selectedMetadata = result.metadata && typeof result.metadata === "object" && !Array.isArray(result.metadata)
          ? result.metadata : {};
        values.push({ ...result, metadata: { ...selectedMetadata, requestId: member.requestId } });
      }
    }
  } else {
    values = await loadReadoutCollection(options.results ?? [], process.cwd(), options.signal, retainValue);
    if (values.length > REPORT_LIMITS.members) throw new Error("Report exceeds the in-memory member limit");
    inputs = await loadReadoutInputs(options.inputs ?? [], taxonomy, process.cwd(), options.signal, retainValue);
  }
  options.signal?.throwIfAborted();
  return { taxonomy, values, inputs };
}

/** Loads, revalidates and aggregates existing results, with deterministic JSON/Markdown. */
export function generateTaxonomyReport(options: TaxonomyReportOptions & { markdown?: true }): Promise<{
  report: ReturnType<typeof buildReadoutV2>; json: string; markdown: string;
}>;
export function generateTaxonomyReport(options: TaxonomyReportOptions): Promise<{
  report: ReturnType<typeof buildReadoutV2>; json: string; markdown: string | undefined;
}>;
export async function generateTaxonomyReport(options: TaxonomyReportOptions) {
  const { taxonomy, values, inputs } = await prepareTaxonomyReportSources(options);
  const report = buildReadoutV2(values, taxonomy, inputs);
  taxonomyReportSchema.parse(report);
  const json = JSON.stringify(report);
  if (Buffer.byteLength(json) > REPORT_LIMITS.jsonBytes) throw new Error("Report JSON exceeds the output byte limit");
  const markdown = options.markdown === false ? undefined : readoutMarkdownV2(report);
  if (markdown !== undefined && Buffer.byteLength(markdown) > REPORT_LIMITS.markdownBytes) throw new Error("Report Markdown exceeds the output byte limit");
  return { report, json, markdown };
}
