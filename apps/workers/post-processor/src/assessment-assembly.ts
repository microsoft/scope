// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { canonicalJsonSha256, elementReuseKey, freshElementRecord, validateAssessmentManifest, validateParsedAssessment,
  type AssessmentManifest, type ElementResultRecord, type Evaluation, type NormalizedTaxonomy, type ScopeAtif } from "taxonomy-engine";
import { parseTaxonomyEvaluation, readTaxonomyEvaluation, type RequestDocument, type TaxonomyEvaluationRef,
  type TaxonomyAssessmentHistoryEntry, taxonomyReportRun } from "shared";
import type { HandlerContext } from "./types.js";
import { uploadAssessment } from "./assessment-publication.js";

type ElementResult = { result: Evaluation; record: ElementResultRecord };
type Generation = Required<Pick<TaxonomyAssessmentHistoryEntry, "assessmentId" | "taxonomyRevisionId" | "experimentId" | "experimentExecutionId">>;

/** Reuse published entries newest-first, retaining only matched envelopes.
 * The checkpoint is a single private work bundle, fenced independently of the final result. */
export async function assembleAssessment(options: {
  request: RequestDocument; generation: Generation; atif: ScopeAtif; inputSha256: string;
  taxonomy: NormalizedTaxonomy; model?: string; ctx: HandlerContext; prefix: string;
  keys?: ReadonlyMap<string, string | null>;
  execute: (ids: string[]) => Promise<Evaluation[]>;
}) {
  const { request, generation, inputSha256, taxonomy, model, ctx, prefix, execute } = options;
  const run = request.run!;
  const history = run.taxonomyAssessmentHistory ?? [];
  const historyById = new Map(history.map(entry => [entry.assessmentId, entry]));
  const revisionFor = (id: string) => {
    const revision = taxonomy.elementRevisionIds?.get(id);
    if (!revision) throw new Error(`Missing exact revision for element '${id}'`);
    return revision;
  };
  const keys = options.keys ?? new Map(taxonomy.elements.map(element =>
    [element.id, elementReuseKey(taxonomy, element, revisionFor(element.id), inputSha256, model)]));
  const planSha256 = canonicalJsonSha256([...keys]);
  const collected = new Map<string, ElementResult>();
  const metadata = { ...generation, projectId: request.projectId, requestId: request._id, runId: run._id };
  const manifest = (elements: ElementResultRecord[]): AssessmentManifest => ({
    contract: "scope/assessment-bundle/v1", assessmentId: generation.assessmentId, taxonomyRevisionId: generation.taxonomyRevisionId,
    taxonomyDigest: taxonomy.digest, inputSha256, elements,
  });
  async function importBundle(ref: TaxonomyEvaluationRef, source: Generation, checkpoint = false) {
    if (ref.schemaVersion !== "scope/taxonomy-run-result/v1" || ref.taxonomyRevisionId !== source.taxonomyRevisionId) {
      throw new Error("Incompatible assessment bundle reference");
    }
    const { bytes } = await readTaxonomyEvaluation(ctx.blobStorage, ref);
    const bundle = parseTaxonomyEvaluation(bytes, run._id);
    const meta = bundle.metadata;
    const index = validateAssessmentManifest(meta, bundle.results);
    if (!index || !meta || typeof meta !== "object" || !("projectId" in meta) || meta.projectId !== request.projectId ||
        !("requestId" in meta) || meta.requestId !== request._id || !("runId" in meta) || meta.runId !== run._id ||
        !("experimentId" in meta) || meta.experimentId !== source.experimentId ||
        !("experimentExecutionId" in meta) || meta.experimentExecutionId !== source.experimentExecutionId ||
        index.assessmentId !== source.assessmentId || index.taxonomyRevisionId !== source.taxonomyRevisionId ||
        index.inputSha256 !== inputSha256) throw new Error("Published assessment identity mismatch");
    if (checkpoint && (index.taxonomyDigest !== taxonomy.digest || !("planSha256" in meta) || meta.planSha256 !== planSha256)) {
      throw new Error("Taxonomy assessment checkpoint integrity mismatch");
    }
    if (!checkpoint) {
      const saved = "wholeRunInput" in meta && meta.wholeRunInput;
      if (!saved || typeof saved !== "object" || !("sha256" in saved) || saved.sha256 !== inputSha256 ||
          !("atif" in saved) || canonicalJsonSha256(saved.atif) !== inputSha256 ||
          !("provenance" in saved) || !("provenanceSha256" in saved) || canonicalJsonSha256(saved.provenance) !== saved.provenanceSha256) {
        throw new Error("Published assessment input or provenance checksum mismatch");
      }
    }
    for (const [i, record] of index.elements.entries()) {
      const original = historyById.get(record.origin.assessmentId);
      if (record.reused && (original?.taxonomyRevisionId !== record.origin.taxonomyRevisionId ||
          original?.result?.contentSha256 !== record.originContentSha256)) {
        throw new Error("Taxonomy assessment refers to an unpublished origin");
      }
      if (collected.has(record.elementId) || !record.reuseKey || keys.get(record.elementId) !== record.reuseKey) continue;
      const result = bundle.results[i];
      if (checkpoint || result.status === "succeeded") {
        if (result.status === "succeeded" && !validateParsedAssessment(result.result,
          taxonomy.elementById.get(record.elementId)!.output, options.atif).assessment) {
          throw new Error("Invalid evidence in a reusable assessment");
        }
        collected.set(record.elementId, { result, record: checkpoint ? record : {
          ...record, reused: true, originContentSha256: record.originContentSha256 ?? ref.contentSha256,
        } });
      }
    }
  }

  const checkpoint = run.taxonomyAssessmentCheckpoint;
  if (checkpoint?.assessmentId === generation.assessmentId && checkpoint.inputSha256 === inputSha256 &&
      checkpoint.planSha256 === planSha256) await importBundle(checkpoint.result, generation, true);

  const fetched = new Set<string>();
  for (let i = history.length - 1; i >= 0 && collected.size < keys.size; i--) {
    const entry = history[i];
    if (entry.legacy || entry.outcome !== "completed") continue;
    if (!entry.result || !entry.inputSha256 || !entry.taxonomyRevisionId || !entry.experimentExecutionId || !entry.experimentId) {
      throw new Error("Invalid published assessment history");
    }
    if (entry.inputSha256 !== inputSha256) continue;
    if (fetched.has(entry.result.url)) throw new Error("Duplicate source bundle in assessment history");
    fetched.add(entry.result.url);
    await importBundle(entry.result, { assessmentId: entry.assessmentId, taxonomyRevisionId: entry.taxonomyRevisionId,
      experimentExecutionId: entry.experimentExecutionId, experimentId: entry.experimentId });
  }

  const missing = taxonomy.elements.filter(element => !collected.has(element.id));
  const origin = { assessmentId: generation.assessmentId, taxonomyRevisionId: generation.taxonomyRevisionId, taxonomyDigest: taxonomy.digest };
  const batchSize = 8;
  for (let start = 0; start < missing.length; start += batchSize) {
    const batch = missing.slice(start, start + batchSize);
    const evaluated = await execute(batch.map(element => element.id));
    if (evaluated.length !== batch.length) throw new Error("Missing element evaluation");
    for (const [i, result] of evaluated.entries()) {
      if (result.element.id !== batch[i].id || result.input.sha256 !== inputSha256) throw new Error("Element evaluation identity mismatch");
      collected.set(batch[i].id, { result, record: freshElementRecord(taxonomy, batch[i], revisionFor(batch[i].id), result, origin, model) });
    }
    if (start + batch.length < missing.length) {
      // Never advertise results from an unknown evaluator (e.g. provider-auto)
      // as resumable. They still appear in the final, complete publication.
      const values = [...collected.values()].filter(row => row.record.reuseKey);
      if (!values.length) continue;
      const result = await uploadAssessment(ctx, `${prefix}/work-${start}.json.gz`, {
        run: taxonomyReportRun(run._id, request._id, request), results: values.map(row => row.result),
        metadata: { ...metadata, planSha256, assessment: manifest(values.map(row => row.record)) },
      }, generation.taxonomyRevisionId);
      const saved = await ctx.collection.updateOne(ctx.ownerFilter, { $set: { "run.taxonomyAssessmentCheckpoint": {
        assessmentId: generation.assessmentId, inputSha256, planSha256, result,
      } } });
      if (saved.matchedCount !== 1) throw new Error("Taxonomy claim became stale before checkpoint");
    }
  }
  const ordered = taxonomy.elements.map(element => collected.get(element.id)!);
  return { results: ordered.map(row => row.result), assessment: manifest(ordered.map(row => row.record)) };
}
