// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import { canonicalJsonSha256 as hash } from "./canonical-json.js";
import { ASSESSMENT_JSON_SCHEMA, PRODUCTION_REPAIR_POLICY } from "./assessment.js";
import { createTaxonomyPromptProgram, TAXONOMY_AX_OUTPUT_CONTRACT, YAML_OBSERVATION_CONTRACT } from "./prompt.js";
import type { Evaluation } from "./engine.js";
import type { NormalizedElement, NormalizedTaxonomy } from "./taxonomy.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().min(1).max(512);
const origin = z.object({ assessmentId: id, taxonomyRevisionId: id, taxonomyDigest: digest }).strict();
const elementRecord = z.object({
  elementId: id, elementRevisionId: id, resultId: digest, reuseKey: digest.nullable(),
  contextDigest: digest, evaluatorFingerprint: digest.nullable(), origin, reused: z.boolean(),
  /** Not self-referential: known only when a later bundle copies the source result. */
  originContentSha256: digest.optional(),
}).strict();

/** Stored with the complete result, never copied to the run's Mongo document. */
export const assessmentManifestSchema = z.object({
  contract: z.literal("scope/assessment-bundle/v1"), assessmentId: id,
  inputSha256: digest, taxonomyRevisionId: id, taxonomyDigest: digest, elements: z.array(elementRecord),
}).strict();
export type AssessmentManifest = z.infer<typeof assessmentManifestSchema>;
export type ElementResultRecord = z.infer<typeof elementRecord>;

/** Only explicitly reviewed handlers receive a taxonomy-independent input projection. */
export function hasElementScopedInput(element: NormalizedElement): boolean {
  return element.implementation.type === "prompt" ||
    (element.handlerProvider?.origin === "builtin" && element.resolvedHandler?.elementScopedInput === true);
}

function contextDigest(taxonomy: NormalizedTaxonomy, element: NormalizedElement) {
  return hash({
    schema: taxonomy.schema_version, surfaces: taxonomy.surfaces,
    enclosingTaxonomy: hasElementScopedInput(element) ? null : taxonomy.digest,
    id: element.id, label: element.label, description: element.description ?? null, category: element.category_id ?? null,
    implementation: element.implementation, preconditions: element.preconditions, output: element.output,
  });
}

/** Version the execution semantics independently from catalog revisions. Unknown
 * provider/model identity permits publication but never reuse. */
function evaluatorFingerprint(element: NormalizedElement, model?: string) {
  if (element.implementation.type === "prompt") {
    if (!model || model === "auto") return null;
    const signature = createTaxonomyPromptProgram(element).getSignature().toJSON();
    return hash({ adapter: "scope/copilot-ax-element/v2", model, ax: "25.3.2", sdk: "1.0.1",
      effectiveSignature: JSON.stringify(signature),
      reasoningEffort: false, wrapper: YAML_OBSERVATION_CONTRACT, contract: TAXONOMY_AX_OUTPUT_CONTRACT,
      schema: ASSESSMENT_JSON_SCHEMA, repair: PRODUCTION_REPAIR_POLICY });
  }
  const provider = element.handlerProvider;
  return provider?.integrity && provider.version
    ? hash({ adapter: "scope/deterministic-element/v2", provider, handler: element.implementation.handler })
    : null;
}

function keyFor(elementRevisionId: string, inputSha256: string, context: string, evaluator: string | null) {
  return evaluator && hash(["taxonome/element-reuse/v1", elementRevisionId, inputSha256, context, evaluator]);
}

/** A match is meaningful only inside one exact request/run and for a successful envelope. */
export function elementReuseKey(taxonomy: NormalizedTaxonomy, element: NormalizedElement, elementRevisionId: string,
  inputSha256: string, model?: string): string | null {
  return keyFor(elementRevisionId, inputSha256, contextDigest(taxonomy, element), evaluatorFingerprint(element, model));
}

/** ID commits to the source evaluation (including attempts), not its new containing bundle. */
export function freshElementRecord(
  taxonomy: NormalizedTaxonomy, element: NormalizedElement, elementRevisionId: string,
  result: Evaluation, origin: ElementResultRecord["origin"], model?: string,
): ElementResultRecord {
  const context = contextDigest(taxonomy, element);
  const evaluator = evaluatorFingerprint(element, model);
  const reuseKey = keyFor(elementRevisionId, result.input.sha256, context, evaluator);
  return { elementId: element.id, elementRevisionId, resultId: hash([origin, elementRevisionId, reuseKey, result]),
    reuseKey, contextDigest: context, evaluatorFingerprint: evaluator, origin, reused: false };
}

/** Validate the preserved source envelope against the bundle index. On report
 * reads independently bind the index to the selected catalog and every element.
 * Legacy bundles have no index, and continue through the strict old digest path. */
export function validateAssessmentManifest(metadata: unknown, results: readonly Evaluation[], taxonomy?: NormalizedTaxonomy) {
  if (!metadata || typeof metadata !== "object" || !("assessment" in metadata)) return undefined;
  const manifest = assessmentManifestSchema.parse(metadata.assessment);
  if (!("taxonomyRevisionId" in metadata) || metadata.taxonomyRevisionId !== manifest.taxonomyRevisionId ||
      manifest.elements.length !== results.length || (taxonomy &&
        (taxonomy.digest !== manifest.taxonomyDigest || taxonomy.elements.length !== results.length))) {
    throw new Error("Assessment manifest does not match the selected taxonomy or results");
  }
  const ids = new Set<string>();
  for (const [i, record] of manifest.elements.entries()) {
    const result = results[i];
    const fresh = manifest.assessmentId === record.origin.assessmentId;
    const element = taxonomy?.elementById.get(record.elementId);
    if (ids.has(record.elementId) || record.elementId !== result.element.id || result.input.sha256 !== manifest.inputSha256 ||
        !("runId" in metadata) || result.input.run_id !== metadata.runId ||
        !("requestId" in metadata) || result.input.request_id !== metadata.requestId ||
        result.taxonomy.digest !== record.origin.taxonomyDigest || fresh === record.reused ||
        (fresh && (record.origin.taxonomyRevisionId !== manifest.taxonomyRevisionId || result.taxonomy.digest !== manifest.taxonomyDigest)) ||
        (fresh === Boolean(record.originContentSha256)) ||
        (!fresh && (!record.reuseKey || result.status !== "succeeded")) ||
        record.reuseKey !== keyFor(record.elementRevisionId, manifest.inputSha256, record.contextDigest, record.evaluatorFingerprint) ||
        record.resultId !== hash([record.origin, record.elementRevisionId, record.reuseKey, result]) ||
        (taxonomy && (!element || contextDigest(taxonomy, element) !== record.contextDigest ||
          (taxonomy.elementRevisionIds && taxonomy.elementRevisionIds.get(element.id) !== record.elementRevisionId)))) {
      throw new Error(`Invalid assessment provenance for element '${record.elementId}'`);
    }
    ids.add(record.elementId);
  }
  return manifest;
}
