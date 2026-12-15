// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import {
  glob,
  readdir,
  realpath,
  stat,
} from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { loadBytes } from "./input.js";
import {
  buildEvidenceIndex,
  parseDefiniteJsonPath,
  validatePersistedAssessment,
} from "./evidence.js";
import {
  persistedEvaluationSchema,
  type Evaluation,
  type SucceededEvaluation,
} from "./engine.js";
import { createInputIdentity } from "./input-identity.js";
import { validateAssessmentManifest } from "./assessment-reuse.js";
import type { InputIdentity } from "./assessment.js";
import type { InputIdentityContext } from "./input-identity.js";
import {
  atifInputOriginKey,
  sourceScopedRunId,
  loadAtifInputs,
  createAtifInputOrigin,
  type AtifInputOrigin,
} from "./archive.js";
import {
  AtifIngestionError,
  originalAtifPath,
  type AtifIngestionDiagnostic,
  type AtifProvenance,
} from "./atif/index.js";
import type { ScopeAtif } from "./scope-atif.js";
import type { NormalizedTaxonomy } from "./taxonomy.js";

export const taxonomyRunResultSchema = z.object({
  run: z.object({
    id: z.string().min(1),
    scenario: z.object({
      id: z.string().min(1),
      label: z.string().min(1),
      task: z.string().optional(),
    }).strict(),
    profile: z.object({
      id: z.string().min(1),
      label: z.string().min(1),
    }).strict(),
  }).strict(),
  results: z.array(persistedEvaluationSchema),
  metadata: z.unknown().optional(),
}).strict();

const readoutErrorSchema = z.object({
  schema_version: z.literal("scope/taxonome-run-error/v1"),
  root: z.string().min(1),
  request_id: z.string().min(1).optional(),
  run_id: z.string().min(1).optional(),
  stage: z.enum(["parse", "evaluation", "cleanup", "cancelled"]),
  error: z.string().min(1),
  atif_provenance: z.unknown().optional(),
  input_origin: z.object({
    selected_input: z.string().min(1),
    archive_root: z.string().min(1).optional(),
  }).strict().optional(),
  atif_diagnostic: z.object({
    code: z.string().min(1),
    stage: z.enum([
      "decoding",
      "container",
      "version",
      "source_validation",
      "upcasting",
      "target_validation",
      "scope_normalization",
      "result_validation",
    ]),
    message: z.string().min(1),
    file: z.string().optional(),
    archive_entry: z.string().optional(),
    jsonl_line: z.number().int().positive().optional(),
    original_path: z.string().min(1),
    normalized_path: z.string().optional(),
    source_version: z.enum([
      "ATIF-v1.6",
      "ATIF-v1.7",
      "ATIF-v1.8",
    ]).optional(),
    target_version: z.enum([
      "ATIF-v1.6",
      "ATIF-v1.7",
      "ATIF-v1.8",
    ]).optional(),
    upcaster: z.string().optional(),
    generated_by: z.string().optional(),
  }).strict().optional(),
}).strict();

export type ReadoutRunV2 = z.infer<typeof taxonomyRunResultSchema>;
export type ReadoutErrorV1 = z.infer<typeof readoutErrorSchema>;

export const reportMemberOutcomeSchema = z.object({
  schema_version: z.literal("scope/taxonome-member-outcome/v1"),
  request_id: z.string().min(1),
  run: taxonomyRunResultSchema.shape.run,
  state: z.enum(["runtime-failure", "missing", "not-evaluable"]),
  error: z.string().optional(),
  reason: z.literal("no-atif").optional(),
}).strict();

const countSchema = z.number().int().nonnegative();
const behaviorCoverageSchema = z.object({
  total: countSchema, assessed: countSchema, negative: countSchema, unknown: countSchema,
  inapplicable: countSchema, error: countSchema, missing: countSchema, not_evaluable: countSchema,
}).strict();
const occurrenceEvidenceSchema = z.object({ run_id: z.string(), occurrence: countSchema,
  references: z.array(z.object({ role: z.string(), path: z.string() }).strict()) }).strict();

/** The complete unreleased shared report contract; transport indices are not reports. */
export const taxonomyReportSchema = z.object({
  schema_version: z.literal("scope/taxonomy-readout/v1"),
  taxonomy_digest: z.string().regex(/^[a-f0-9]{64}$/),
  failed_runs: z.array(readoutErrorSchema),
  members: z.array(z.object({
    run_id: z.string().min(1), request_id: z.string().min(1).optional(),
    scenario: taxonomyRunResultSchema.shape.run.shape.scenario,
    profile: taxonomyRunResultSchema.shape.run.shape.profile,
    state: z.enum(["completed", "runtime-failure", "missing", "not-evaluable"]),
    error: z.string().optional(), reason: z.literal("no-atif").optional(),
  }).strict()),
  coverage: z.object({ total: countSchema, completed: countSchema, runtime_failure: countSchema,
    missing: countSchema, not_evaluable: countSchema }).strict(),
  groups: z.array(z.object({
    scenario: taxonomyRunResultSchema.shape.run.shape.scenario,
    profile: taxonomyRunResultSchema.shape.run.shape.profile,
    behaviors: z.array(z.object({
      element_id: z.string(), label: z.string(), category_id: z.string().optional(),
      coverage: behaviorCoverageSchema, distinct_runs: countSchema, occurrences: countSchema,
      evidence: z.array(occurrenceEvidenceSchema),
      sources: z.array(z.object({
        source: z.record(z.string(), z.unknown()), distinct_runs: countSchema, occurrences: countSchema,
        evidence: z.array(occurrenceEvidenceSchema),
      }).strict()),
    }).strict()),
  }).strict()),
}).strict();

/** OpenAPI 3.1 consumers can use the shared contract without sharing a Zod runtime instance. */
export const taxonomyReportJsonSchema = z.toJSONSchema(taxonomyReportSchema);

export interface ValidReadoutInput {
  kind?: "valid";
  atif: ScopeAtif;
  atif_provenance?: AtifProvenance;
  source: string;
  context?: InputIdentityContext;
  identity?: InputIdentity;
  origin?: AtifInputOrigin;
}

export interface InvalidReadoutInput {
  kind: "invalid";
  source: string;
  root: string;
  requestId?: string;
  runId?: string;
  error: string;
  atif_diagnostic?: AtifIngestionDiagnostic;
  origin?: AtifInputOrigin;
}

export type ReadoutInput = ValidReadoutInput | InvalidReadoutInput;

/** Interactive aggregates group by physical member, but each evaluation must validate against its original envelope and input. */
export interface ReadoutEvaluationBinding {
  envelope: Pick<ReadoutRunV2, "run" | "metadata">;
  input: ReadoutInput;
}

/** Validated identities are cached for this immutable input snapshot only. */
interface ReadoutInputIndex {
  readonly byKey: ReadonlyMap<string, ValidReadoutInput>;
  readonly byHash: ReadonlyMap<string, readonly ValidReadoutInput[]>;
  readonly identities: ReadonlyMap<ValidReadoutInput, InputIdentity>;
}

/** Recompute each input identity once; reject supplied metadata conflicts and ambiguous source keys. */
function createReadoutInputIndex(inputs: readonly ReadoutInput[]): ReadoutInputIndex {
  const byKey = new Map<string, ValidReadoutInput>();
  const byHash = new Map<string, ValidReadoutInput[]>();
  const identities = new Map<ValidReadoutInput, InputIdentity>();
  for (const input of inputs) {
    if (input.kind === "invalid") continue;
    const identity = createInputIdentity(input.atif, input.context);
    if (input.identity && (input.identity.normalization !== identity.normalization ||
        input.identity.sha256 !== identity.sha256 ||
        (["trajectory_id", "session_id", "request_id", "run_id", "archive_root"] as const).some(field =>
          input.identity?.[field] !== undefined && input.identity[field] !== identity[field]))) {
      throw new Error(`Readout evidence '${input.source}' supplied identity metadata that does not match its normalized ATIF`);
    }
    identities.set(input, identity);
    const sameHash = byHash.get(identity.sha256) ?? [];
    sameHash.push(input);
    byHash.set(identity.sha256, sameHash);
    const key = input.origin
      ? `${atifInputOriginKey(input.origin)}\0${identity.sha256}`
      : `${identity.sha256}\0${identity.request_id ?? ""}\0${identity.run_id ?? ""}`;
    const existing = byKey.get(key);
    if (existing && existing.source !== input.source) {
      throw new Error(`Readout evidence identity '${key}' is duplicated between '${existing.source}' and '${input.source}'`);
    }
    byKey.set(key, input);
  }
  return { byKey, byHash, identities };
}

const readoutRunSchema = taxonomyRunResultSchema;

const hasGlobMagic = (pattern: string) => /[*?[\]{}]/.test(pattern);

function recognizableResult(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(item => recognizableResult(item));
  }
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    "run" in record ||
    "results" in record ||
    (
      typeof record.schema_version === "string" &&
      record.schema_version.startsWith("scope/taxonome-run-error/")
    )
  );
}

async function readResultFile(
  path: string,
  requireRecognizable: boolean,
  signal?: AbortSignal,
): Promise<unknown | undefined> {
  let value: unknown;
  try {
    const bytes = await loadBytes(path, { maxBytes: 32 * 1024 * 1024, signal });
    const expanded = bytes[0] === 0x1f && bytes[1] === 0x8b
      ? gunzipSync(bytes, { maxOutputLength: 32 * 1024 * 1024 }) : bytes;
    value = JSON.parse(expanded.toString("utf8")) as unknown;
  } catch (error) {
    throw new Error(
      `Readout result '${path}' is malformed JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!recognizableResult(value)) {
    if (requireRecognizable) {
      throw new Error(
        `Readout result '${path}' is not a recognized Taxonome result or error record`,
      );
    }
    return undefined;
  }
  const items = Array.isArray(value) ? value : [value];
  for (const item of items) {
    if (
      !taxonomyRunResultSchema.safeParse(item).success &&
      !readoutErrorSchema.safeParse(item).success &&
      !reportMemberOutcomeSchema.safeParse(item).success
    ) {
      throw new Error(
        `Readout result '${path}' uses a stale or invalid Taxonome result shape; recompute it with taxonome run --force.`,
      );
    }
  }
  return value;
}

/** Resolves explicit files, directories, and quoted result globs deterministically. */
export async function resolveReadoutFiles(
  patterns: readonly string[],
  cwd = process.cwd(),
): Promise<string[]> {
  if (!patterns.length) throw new Error("At least one readout input is required");
  const resolved = new Set<string>();
  for (const pattern of patterns) {
    const matches: string[] = [];
    if (/^https?:\/\//i.test(pattern)) {
      matches.push(pattern);
    } else if (hasGlobMagic(pattern)) {
      for await (const match of glob(pattern, { cwd })) {
        const path = isAbsolute(match) ? match : resolve(cwd, match);
        if ((await stat(path)).isFile()) matches.push(path);
      }
    } else {
      const path = isAbsolute(pattern) ? pattern : resolve(cwd, pattern);
      let details;
      try {
        details = await stat(path);
      } catch {
        details = undefined;
      }
      if (details?.isFile()) {
        matches.push(path);
      } else if (details?.isDirectory()) {
        const children = (await readdir(path))
          .filter(name => name.endsWith(".json") || name.endsWith(".json.gz"))
          .map(name => resolve(path, name))
          .sort();
        for (const child of children) {
          const value = await readResultFile(child, false);
          if (value !== undefined) matches.push(child);
        }
      }
    }
    if (!matches.length) {
      throw new Error(`Readout input '${pattern}' matched no recognized files`);
    }
    matches.sort();
    for (const match of matches) resolved.add(match);
  }
  return [...resolved].sort();
}

/** Loads result collections while preserving current single-array input support. */
export async function loadReadoutCollection(
  patterns: readonly string[],
  cwd = process.cwd(),
  signal?: AbortSignal,
  retain?: (value: unknown) => void,
): Promise<unknown[]> {
  const files = await resolveReadoutFiles(patterns, cwd);
  const values: unknown[] = [];
  let retainedBytes = 0;
  for (const file of files) {
    const value = await readResultFile(file, true, signal);
    retainedBytes += Buffer.byteLength(JSON.stringify(value));
    if (retainedBytes > 128 * 1024 * 1024) throw new Error("Report exceeds the retained input byte limit");
    retain?.(value);
    if (Array.isArray(value)) values.push(...value);
    else values.push(value);
    if (values.length > 250_000) throw new Error("Report exceeds the in-memory member limit");
  }
  return values;
}

/** Resolves repeatable plain-ATIF or local Scope-archive evidence selections. */
export async function loadReadoutInputs(
  patterns: readonly string[],
  taxonomy: NormalizedTaxonomy,
  cwd = process.cwd(),
  signal?: AbortSignal,
  retain?: (value: unknown) => void,
): Promise<ReadoutInput[]> {
  if (!patterns.length) {
    throw new Error("At least one --inputs pattern is required");
  }
  const files = new Set<string>();
  for (const pattern of patterns) {
    const matches: string[] = [];
    if (/^https?:\/\//i.test(pattern)) {
      matches.push(pattern);
    } else if (hasGlobMagic(pattern)) {
      for await (const match of glob(pattern, { cwd })) {
        const path = isAbsolute(match) ? match : resolve(cwd, match);
        if ((await stat(path)).isFile()) matches.push(path);
      }
    } else {
      const path = isAbsolute(pattern) ? pattern : resolve(cwd, pattern);
      try {
        if ((await stat(path)).isFile()) matches.push(path);
      } catch {
        // Explicit unavailable paths are retained as invalid evidence roots.
      }
      if (!matches.length) matches.push(path);
    }
    if (!matches.length) {
      throw new Error(`Readout evidence pattern '${pattern}' matched no files`);
    }
    matches.sort();
    for (const match of matches) files.add(match);
  }

  const inputs: ReadoutInput[] = [];
  const append = (input: ReadoutInput) => {
    retain?.(input);
    inputs.push(input);
  };
  let retainedBytes = 0;
  for (const file of [...files].sort()) {
    let canonicalFile = file;
    try {
      canonicalFile = /^https?:\/\//i.test(file) ? file : await realpath(file);
    } catch {
      // Stable lexical locator is authoritative for unavailable evidence.
    }
    let loaded;
    try {
      loaded = await loadAtifInputs(file, taxonomy, {
        maxCompressedBytes: 32 * 1024 * 1024, maxRetainedBytes: 32 * 1024 * 1024,
      }, { signal });
    } catch (error) {
      signal?.throwIfAborted();
      append({
        kind: "invalid",
        source: `${file}#input`,
        root: "input",
        error: error instanceof Error ? error.message : String(error),
        origin: { selected_input: canonicalFile },
        ...(error instanceof AtifIngestionError
          ? {
            atif_diagnostic: structuredClone(error.diagnostic),
          }
          : {}),
      });
      continue;
    }
    for (const source of loaded) {
      const origin = createAtifInputOrigin(canonicalFile, source);
      if (source.error) {
        append({
          kind: "invalid",
          source: file,
          root: source.root,
          ...(source.requestId ? { requestId: source.requestId } : {}),
          ...(source.runId ? { runId: source.runId } : {}),
          error: source.error.message,
          origin,
          ...(source.error instanceof AtifIngestionError
            ? {
              atif_diagnostic: structuredClone(
                source.error.diagnostic,
              ),
            }
            : {}),
        });
        continue;
      }
      if (!source.atif) {
        throw new Error(
          `Readout evidence '${file}' root '${source.root}' has no ATIF`,
        );
      }
      retainedBytes += Buffer.byteLength(JSON.stringify(source.atif));
      if (retainedBytes > 128 * 1024 * 1024) throw new Error("Report exceeds the retained input byte limit");
      append({
        kind: "valid",
        atif: source.atif,
        ...(source.provenance
          ? { atif_provenance: source.provenance }
          : {}),
        source: `${file}#${source.root}`,
        origin,
        context: {
          ...(source.inputKind === "archive"
            ? { archiveRoot: source.root }
            : {}),
          requestId: source.requestId,
          runId: source.runId,
        },
        identity: createInputIdentity(source.atif, {
          ...(source.inputKind === "archive"
            ? { archiveRoot: source.root }
            : {}),
          requestId: source.requestId,
          runId: source.runId,
        }),
      });
    }
  }
  return inputs;
}

function sourceAttribution(
  atif: ScopeAtif,
  evaluation: SucceededEvaluation,
  occurrenceIndex: number,
) {
  if (
    evaluation.result.state !== "completed" ||
    evaluation.result.observed !== true
  ) return [];
  const occurrence = evaluation.result.occurrences[occurrenceIndex];
  const evidenceIndex = buildEvidenceIndex(atif);
  const available = new Map(
    (atif.extra?.scope?.available_sources ?? []).map(source => [
      source.id,
      source,
    ]),
  );
  const sources = new Map<string, Record<string, unknown>>();
  for (const reference of occurrence.evidence) {
    const resolution = evidenceIndex.get(
      parseDefiniteJsonPath(reference.path).canonical,
    );
    const node = resolution?.node as Record<string, unknown> | undefined;
    let sourceId: string | undefined;
    if (resolution?.type === "scope.discovery") {
      sourceId = typeof node?.source_id === "string"
        ? node.source_id
        : undefined;
    } else if (resolution?.callPath) {
      const call = evidenceIndex.get(resolution.callPath)?.node as {
        extra?: { scope?: { source_id?: string } };
      } | undefined;
      sourceId = call?.extra?.scope?.source_id;
    }
    const source = sourceId ? available.get(sourceId) : undefined;
    if (source) sources.set(source.id, source);
  }
  return [...sources.values()];
}

/** Builds dynamic behavior/source frequencies after exact-input revalidation. */
export function buildReadoutV2(
  value: unknown,
  taxonomy: NormalizedTaxonomy,
  inputs: readonly ReadoutInput[],
  bindings?: ReadonlyMap<string, ReadonlyMap<string, ReadoutEvaluationBinding>>,
) {
  const values = Array.isArray(value) ? value : [value];
  const runs: ReadoutRunV2[] = [];
  const failedRuns: ReadoutErrorV1[] = [];
  const outcomes = new Map<string, z.infer<typeof reportMemberOutcomeSchema>>();
  for (const item of values) {
    const outcome = reportMemberOutcomeSchema.safeParse(item);
    if (outcome.success) {
      if (outcomes.has(outcome.data.run.id)) throw new Error("Duplicate report outcome");
      outcomes.set(outcome.data.run.id, outcome.data);
      runs.push({ run: outcome.data.run, results: [], metadata: { requestId: outcome.data.request_id } });
      continue;
    }
    const failed = readoutErrorSchema.safeParse(item);
    if (failed.success) {
      failedRuns.push(failed.data);
      continue;
    }
    runs.push(readoutRunSchema.parse(item));
  }

  const inputIndex = createReadoutInputIndex(inputs);

  for (const input of inputs) {
    if (input.kind !== "invalid") continue;
    const represented = failedRuns.some(failure =>
      failure.stage === "parse" &&
      failure.root === input.root &&
      (
        failure.input_origin === undefined ||
        input.origin === undefined ||
        isDeepStrictEqual(failure.input_origin, input.origin)
      ) &&
      (
        input.requestId === undefined ||
        failure.request_id === input.requestId
      ) &&
      (
        input.runId === undefined ||
        failure.run_id === input.runId
      )
    );
    if (!represented) {
      throw new Error(
        `Readout evidence '${input.source}' root '${input.root}' is invalid but no matching persisted Taxonome error record was supplied: ${input.error}`,
      );
    }
  }

  const runIds = new Set<string>();
  const groups = new Map<string, Array<{
    run: ReadoutRunV2;
    inputs: Map<string, ScopeAtif>;
  }>>();
  for (const run of runs) {
    if (runIds.has(run.run.id)) {
      throw new Error(`Duplicate readout run '${run.run.id}'`);
    }
    runIds.add(run.run.id);
    if (new Set(run.results.map(result => result.element.id)).size !== run.results.length) {
      throw new Error(`Run '${run.run.id}' contains duplicate element results`);
    }
    const matchedInputs = new Map<string, ScopeAtif>();
    const manifest = validateAssessmentManifest(run.metadata, run.results, taxonomy);
    for (const [index, evaluation] of run.results.entries()) {
      if (!manifest?.elements[index].reused && (evaluation.taxonomy.digest !== taxonomy.digest || evaluation.taxonomy.id !== taxonomy.id ||
          evaluation.taxonomy.version !== taxonomy.version)) {
        throw new Error(
          `Readout result taxonomy digest '${evaluation.taxonomy.digest}' does not match '${taxonomy.digest}'`,
        );
      }
      const element = taxonomy.elementById.get(evaluation.element.id);
      if (!element) {
        throw new Error(
          `Readout result references unknown element '${evaluation.element.id}'`,
        );
      }
      const binding = bindings?.get(run.run.id)?.get(element.id);
      const original = binding?.envelope ?? run;
      const metadata = original.metadata as Record<string, unknown> | undefined;
      const sourceMetadata = metadata?.source as
        | Record<string, unknown>
        | undefined;
      const originResult = z.object({
        selected_input: z.string().min(1),
        archive_root: z.string().min(1).optional(),
      }).strict().safeParse(sourceMetadata?.input_origin);
      const origin = originResult.success
        ? originResult.data
        : undefined;
      if (sourceMetadata?.input_origin !== undefined && !originResult.success) throw new Error("Invalid readout source origin");
      // CLI batch wrappers are source-scoped; the retained assessment still belongs
      // to the physical run, which is independently checked against matched ATIF below.
      if (evaluation.input.run_id !== undefined && evaluation.input.run_id !== original.run.id &&
          (!origin || sourceScopedRunId(evaluation.input.run_id, origin) !== original.run.id)) {
        throw new Error("Readout evaluation does not belong to its exact run");
      }
      if (typeof metadata?.requestId === "string" && evaluation.input.request_id !== undefined &&
          evaluation.input.request_id !== metadata.requestId) {
        throw new Error("Readout evaluation does not belong to its exact request");
      }
      const candidates = origin ? [] : (inputIndex.byHash.get(evaluation.input.sha256) ?? []).filter(input => {
        const identity = inputIndex.identities.get(input)!;
        return (["request_id", "run_id", "archive_root"] as const).every(field =>
          evaluation.input[field] === undefined || evaluation.input[field] === identity[field]);
      });
      const matched = origin
        ? inputIndex.byKey.get(
          `${atifInputOriginKey(origin)}\0${evaluation.input.sha256}`,
        )
        : candidates.length === 1 ? candidates[0] : undefined;
      if (!matched) {
        if (!origin && candidates.length > 1) {
          throw new Error(
            `Readout result input '${evaluation.input.sha256}' is ambiguous across source origins`,
          );
        }
        throw new Error(
          `Readout result input '${evaluation.input.sha256}' has no matching --inputs evidence`,
        );
      }
      if (binding && binding.input !== matched) {
        throw new Error("Readout evaluation does not match the selected physical member input");
      }
      const matchedIdentity = inputIndex.identities.get(matched)!;
      if (evaluation.input.normalization !== matchedIdentity.normalization) {
        throw new Error("Readout result normalization contract mismatch");
      }
      for (const field of [
        "trajectory_id",
        "session_id",
        "request_id",
        "run_id",
        "archive_root",
      ] as const) {
        if (
          evaluation.input[field] !== undefined &&
          evaluation.input[field] !== matchedIdentity[field]
        ) {
          throw new Error(
            `Readout result input identity field '${field}' does not match --inputs evidence`,
          );
        }
      }
      matchedInputs.set(evaluation.element.id, matched.atif);
      if (evaluation.status === "succeeded") {
        const validation = validatePersistedAssessment(
          evaluation.result,
          element.output,
          matched.atif,
        );
        if (!validation.assessment) {
          const diagnosticSummary = validation.diagnostics.map(item =>
            `${item.code}${
              item.evidence_path
                ? ` at ${item.evidence_path}`
                : ""
            }`
          ).join(", ");
          const evidenceDiagnostic = validation.diagnostics.find(
            item => item.evidence_path,
          );
          if (evidenceDiagnostic?.evidence_path &&
            matched.atif_provenance) {
            let original: ReturnType<typeof originalAtifPath> = {
              path: matched.atif_provenance.container_prefix,
              source: matched.atif_provenance.source,
            };
            if (evidenceDiagnostic.code !== "invalid_jsonpath") {
              try {
                original = originalAtifPath(
                  matched.atif_provenance,
                  evidenceDiagnostic.evidence_path,
                );
              } catch {
                // Invalid result paths retain source context without being parsed.
              }
            }
            throw new AtifIngestionError({
              code: "atif_readout_evidence_mismatch",
              stage: "result_validation",
              message:
                `Readout result '${run.run.id}/${element.id}' has invalid evidence: ` +
                diagnosticSummary,
              ...(original.source ??
                matched.atif_provenance.source),
              original_path: original.path,
              normalized_path: evidenceDiagnostic.evidence_path,
              source_version:
                matched.atif_provenance.source_version,
              target_version: "ATIF-v1.8",
              ...(original.generated_by
                ? { generated_by: original.generated_by }
                : {}),
            });
          }
          throw new Error(
            `Readout result '${run.run.id}/${element.id}' has invalid evidence: ` +
            diagnosticSummary,
          );
        }
      }
    }
    const key = JSON.stringify([run.run.scenario.id, run.run.profile.id]);
    const group = groups.get(key) ?? [];
    group.push({ run, inputs: matchedInputs });
    groups.set(key, group);
  }

  return {
    schema_version: "scope/taxonomy-readout/v1",
    taxonomy_digest: taxonomy.digest,
    failed_runs: failedRuns,
    members: runs.map(run => {
      const outcome = outcomes.get(run.run.id);
      const metadata = run.metadata as { requestId?: string } | undefined;
      return { run_id: run.run.id, ...(metadata?.requestId ? { request_id: metadata.requestId } : {}),
        scenario: run.run.scenario, profile: run.run.profile, state: outcome?.state ?? "completed",
        ...(outcome?.error ? { error: outcome.error } : {}), ...(outcome?.reason ? { reason: outcome.reason } : {}) };
    }),
    coverage: { total: runs.length + failedRuns.length, completed: runs.length - outcomes.size,
      runtime_failure: [...outcomes.values()].filter(item => item.state === "runtime-failure").length + failedRuns.length,
      missing: [...outcomes.values()].filter(item => item.state === "missing").length,
      not_evaluable: [...outcomes.values()].filter(item => item.state === "not-evaluable").length },
    groups: [...groups.values()].map(group => ({
      scenario: group[0].run.run.scenario,
      profile: group[0].run.run.profile,
      behaviors: taxonomy.elements.map(element => {
        const coverage = {
          total: group.length,
          assessed: 0,
          negative: 0,
          unknown: 0,
          inapplicable: 0,
          error: 0,
          missing: 0,
          not_evaluable: 0,
        };
        const sourceCounts = new Map<string, {
          source: Record<string, unknown>;
          runs: Set<string>;
          occurrences: number;
          evidence: unknown[];
        }>();
        let distinctRuns = 0;
        let occurrenceCount = 0;
        const evidence: z.infer<typeof occurrenceEvidenceSchema>[] = [];

        for (const item of group) {
          const outcome = outcomes.get(item.run.run.id);
          if (outcome) {
            if (outcome.state === "runtime-failure") coverage.error++;
            else if (outcome.state === "not-evaluable") coverage.not_evaluable++;
            else coverage.missing++;
            continue;
          }
          const evaluation = item.run.results.find(result =>
            result.element.id === element.id
          );
          if (!evaluation) {
            coverage.unknown++;
            coverage.missing++;
            continue;
          }
          if (evaluation.status === "failed") {
            coverage.error++;
            continue;
          }
          const result = evaluation.result;
          if (!("observed" in result)) {
            if (result.state === "indeterminate") coverage.unknown++;
            else coverage.inapplicable++;
            continue;
          }
          coverage.assessed++;
          if (!result.observed) {
            coverage.negative++;
            continue;
          }

          distinctRuns++;
          occurrenceCount += result.occurrences.length;
          const atif = item.inputs.get(element.id)!;
          result.occurrences.forEach((occurrence, occurrenceIndex) => {
            evidence.push({ run_id: item.run.run.id, occurrence: occurrenceIndex, references: occurrence.evidence });
            const sources = sourceAttribution(
              atif,
              evaluation,
              occurrenceIndex,
            );
            for (const source of sources) {
              const key = JSON.stringify([
                source.surface_id,
                source.id,
              ]);
              const count = sourceCounts.get(key) ?? {
                source,
                runs: new Set<string>(),
                occurrences: 0,
                evidence: [],
              };
              count.runs.add(item.run.run.id);
              count.occurrences++;
              count.evidence.push({
                run_id: item.run.run.id,
                occurrence: occurrenceIndex,
                references: occurrence.evidence,
              });
              sourceCounts.set(key, count);
            }
          });
        }

        return {
          element_id: element.id,
          label: element.label,
          ...(element.category_id
            ? { category_id: element.category_id }
            : {}),
          coverage,
          distinct_runs: distinctRuns,
          occurrences: occurrenceCount,
          evidence,
          sources: [...sourceCounts.values()].map(count => ({
            source: count.source,
            distinct_runs: count.runs.size,
            occurrences: count.occurrences,
            evidence: count.evidence,
          })),
        };
      }),
    })),
  };
}

/** Renders deterministic readout counts and reference drill-downs as Markdown. */
export function readoutMarkdownV2(
  report: ReturnType<typeof buildReadoutV2>,
): string {
  const lines = ["# Taxonome behavior report", "",
    `Runs: ${report.coverage.total}; completed: ${report.coverage.completed}; runtime-failure: ${report.coverage.runtime_failure}; missing: ${report.coverage.missing}; not-evaluable: ${report.coverage.not_evaluable}`, ""];
  for (const group of report.groups) {
    lines.push(
      `## ${markdownText(group.scenario.label)} / ${markdownText(group.profile.label)}`,
      "",
      "| Behavior / source | Distinct runs / total | Occurrences | Assessed | Negative | Unknown | Inapplicable | Error |",
      "|---|---:|---:|---:|---:|---:|---:|---:|",
    );
    for (const behavior of group.behaviors) {
      const coverage = behavior.coverage;
      lines.push(
        `| ${markdownText(behavior.label)} | ${behavior.distinct_runs}/${coverage.total} | ${behavior.occurrences} | ${coverage.assessed} | ${coverage.negative} | ${coverage.unknown} | ${coverage.inapplicable} | ${coverage.error} |`,
      );
      for (const source of behavior.sources) {
        const label = markdownText(String(source.source.label ?? "(unattributed)"));
        lines.push(
          `| ${markdownText(behavior.label)} / ${label} | ${source.distinct_runs}/${coverage.total} | ${source.occurrences} | ${coverage.assessed} | ${coverage.negative} | ${coverage.unknown} | ${coverage.inapplicable} | ${coverage.error} |`,
        );
      }
    }
    lines.push("");
    for (const behavior of group.behaviors) {
      if (behavior.coverage.missing || behavior.coverage.not_evaluable) {
        lines.push(`${markdownText(behavior.label)}: missing ${behavior.coverage.missing}; not-evaluable ${behavior.coverage.not_evaluable}.`, "");
      }
    }
    for (const behavior of group.behaviors) {
      if (!behavior.evidence.length) continue;
      lines.push(
        `### ${markdownText(behavior.label)} evidence`,
        "",
        "```json",
        JSON.stringify(
          behavior.evidence,
          null,
          2,
        ).replaceAll("`", "\\u0060").replaceAll("<", "\\u003c"),
        "```",
        "",
      );
    }
  }
  if (report.failed_runs.length) {
    lines.push("## Failed runs", "");
    for (const failure of report.failed_runs) {
      const identity = failure.run_id ?? failure.request_id ?? failure.root;
      lines.push(`- ${markdownText(identity)} (${failure.stage}): ${markdownText(failure.error)}`);
    }
    lines.push("");
  }
  const terminal = report.members.filter(member => member.state !== "completed");
  if (terminal.length) {
    lines.push("## Non-success members", "");
    for (const member of terminal) lines.push(`- ${markdownText(member.request_id ?? "")} / ${markdownText(member.run_id)}: ${member.state}${member.error ? `: ${markdownText(member.error)}` : ""}${member.reason ? `: ${member.reason}` : ""}`);
    lines.push("");
  }
  return lines.join("\n");
}

/** Keep user-authored labels/errors as inert text in reports. */
function markdownText(value: string): string {
  return value.replace(/[^\p{L}\p{N} ._/-]/gu, character => `&#${character.codePointAt(0)};`);
}
