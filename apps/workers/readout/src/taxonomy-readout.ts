// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { generateTaxonomyReport, generateScopeInteractiveReport, INTERACTIVE_REPORT_LIMITS, REPORT_LIMITS, validateAssessmentManifest,
  type ImportedReportRun, type ReportProfile, type TaxonomyReportOptions, type TaxonomyReportMember } from "taxonomy-engine";
import {
  PROCESSING_LEASE_MS, TAXONOMY_LIMITS as L, TaxonomyArtifactError, parseTaxonomyEvaluation,
  readTaxonomyEvaluation, startClaimRenewal, taxonomyExecutionFilter, taxonomySha256, withRetry,
  inspectExecutionAssessment, taxonomyReportRun, readTaxonomyBytes, taxonomyOutputEligibility, experimentSelections,
  type TaxonomyAttempt, type TaxonomyAssessmentHistoryEntry,
  type BlobStorage, type ExperimentCollections, type ExperimentDocument, type ExperimentRequestState,
  type ExactProfileVersion, type ExperimentBaseline, type ExperimentStore, type ExperimentTaxonomySelection, type RequestDocument, type RunHistoryDocument,
  type TaxonomyReadoutJob, type TaxonomyInteractiveArtifact, type TaxonomyAtifHandler,
} from "shared";
import { writeTaxonomyParts } from "./taxonomy-part-writer.js";
import { interactiveAttempt } from "./taxonomy-interactive-source.js";

type Member = Pick<ExperimentRequestState, "requestId" | "runId" | "taxonomyOutcome">;
type Storage = Pick<BlobStorage, "openBlobReadStream" | "uploadJsonStream" | "uploadText">;

interface Reader {
  experiments: ExperimentCollections["experiments"];
  store: Pick<ExperimentStore, "iterateExecutionRequestPages">;
  storage: Storage;
  atifHandler(): Promise<TaxonomyAtifHandler | undefined>;
  profileVersions(projectId: string, selections: readonly ExperimentBaseline[]): Promise<ExactProfileVersion[]>;
  taxonomy(projectId: string, pin: ExperimentTaxonomySelection): Promise<TaxonomyReportOptions["taxonomy"]>;
  requests(projectId: string, ids: string[]): Promise<(Pick<RequestDocument, "_id" | "run"> &
    Partial<Pick<RequestDocument, "scenario" | "taskPromptId" | "profileId" | "profileVersionId" |
      "model" | "workerType" | "agentVersion" | "reasoningEffort" | "agentsMdPromptId" | "personaInstructions" |
      "mcpServers" | "skillRevisions" | "codebaseRevisionId" | "resources" | "extensions" | "maxIterations">>)[]>;
  history(projectId: string, pairs: readonly Member[]): Promise<RunHistoryDocument[]>;
}

class Superseded extends Error {}
class AwaitingTaxonomy extends Error {}
const DEPENDENCY_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** Only live attempts can be (re)armed. Never snapshot a pre-attach skip or an active producer as missing. */
function inspectMember(run: (TaxonomyAttempt & { taxonomyAssessmentHistory?: TaxonomyAssessmentHistoryEntry[] }) | undefined,
  live: boolean, pin: ExperimentTaxonomySelection, job: TaxonomyReadoutJob, pair: Member,
  atifHandler: TaxonomyAtifHandler | undefined) {
  const outcome = inspectExecutionAssessment(run, live, pin, job.experimentId, job.experimentExecutionId,
    pair.taxonomyOutcome, atifHandler);
  if (outcome.state === "pending") throw new AwaitingTaxonomy("Waiting for pinned Taxonome evaluations");
  return outcome;
}

/** Reused immutable evaluations need the same request, run and taxonomy, not the original execution ID. */
async function memberOutcome(
  storage: Storage, pair: Member, inspected: ReturnType<typeof inspectMember>, pin: ExperimentTaxonomySelection,
  experimentId: string, history: readonly TaxonomyAssessmentHistoryEntry[],
) {
  if (inspected.state !== "completed") return inspected;
  try {
    if (inspected.ref.schemaVersion !== "scope/taxonomy-run-result/v1") {
      throw new TaxonomyArtifactError(409, "Unsupported taxonomy evaluation reference version");
    }
    const { bytes } = await readTaxonomyEvaluation(storage, inspected.ref);
    const result = parseTaxonomyEvaluation(bytes, pair.runId);
    const metadata = result.metadata;
    if (!metadata || typeof metadata !== "object" ||
        !("requestId" in metadata) || metadata.requestId !== pair.requestId ||
        !("runId" in metadata) || metadata.runId !== pair.runId ||
        !("taxonomyRevisionId" in metadata) || metadata.taxonomyRevisionId !== pin.taxonomyRevisionId ||
        !("taxonomyRef" in metadata) || metadata.taxonomyRef !== pin.ref ||
        !("experimentId" in metadata) || typeof metadata.experimentId !== "string" ||
        (!("entry" in inspected) && metadata.experimentId !== experimentId)) {
      throw new TaxonomyArtifactError(409, "Taxonomy evaluation does not match the pinned member");
    }
    if ("entry" in inspected && !inspected.entry.legacy) {
      const selected = inspected.entry;
      const manifest = validateAssessmentManifest(metadata, result.results);
      if (!manifest || manifest.assessmentId !== selected.assessmentId || manifest.inputSha256 !== selected.inputSha256 ||
          selected.experimentId !== metadata.experimentId || !("experimentExecutionId" in metadata) ||
          selected.experimentExecutionId !== metadata.experimentExecutionId ||
          manifest.elements.some(({ reused, origin, originContentSha256 }) => reused && !history.some(row =>
            row.assessmentId === origin.assessmentId && row.taxonomyRevisionId === origin.taxonomyRevisionId &&
            row.result?.contentSha256 === originContentSha256))) {
        throw new TaxonomyArtifactError(409, "Assessment selection or source provenance does not match run history");
      }
    }
    return { state: "completed", result } as const;
  } catch (error) {
    // Invalid evidence remains visible for this exact position. Resource/transport failures fail the generation.
    if (error instanceof TaxonomyArtifactError && error.status === 409) return { state: "runtime-failure", error: error.message } as const;
    throw error;
  }
}

/** Scope selects exact members; Taxonome owns all evidence validation and report content. */
async function stageReadout(
  reader: Reader, job: TaxonomyReadoutJob, execution: ExperimentDocument["execution"], prefix: string, generation: string,
  assertOwned: () => Promise<void>,
) {
  const taxonomy = execution.taxonomy;
  if (!taxonomy || taxonomy.taxonomyRevisionId !== job.taxonomyRevisionId || execution.requests.entryCount > L.members) {
    throw new Error("Invalid taxonomy pin or member count for typed readout");
  }
  const { projectId, experimentId } = job;
  const atifHandler = await reader.atifHandler();

  async function* inspectedMembers(pin: ExperimentTaxonomySelection) {
    let seen = 0;
    for await (const page of reader.store.iterateExecutionRequestPages(job, L.page, true)) {
      await assertOwned();
      seen += page.length;
      if (!page.length || page.length > L.page || seen > execution.requests.entryCount) {
        throw new Error("Invalid typed readout member page");
      }
      const current = new Map((await withRetry(() => reader.requests(projectId, page.map(ref => ref.requestId))))
        .map(row => [row._id, row]));
      const archived = page.filter(ref => current.get(ref.requestId)?.run?._id !== ref.runId);
      const history = new Map((archived.length ? await withRetry(() => reader.history(projectId, archived)) : [])
        .map(row => [row._id, row]));

      for (const pair of page) {
        const run = current.get(pair.requestId)?.run;
        const live = run?._id === pair.runId;
        const archivedAttempt = history.get(pair.runId);
        const exact = live ? run : archivedAttempt?.requestId === pair.requestId ? archivedAttempt : undefined;
        yield { pair, request: current.get(pair.requestId), exact: exact?._id === pair.runId ? exact : undefined,
          inspected: inspectMember(exact?._id === pair.runId ? exact : undefined, live, pin, job, pair, atifHandler) };
      }
    }
    if (seen !== execution.requests.entryCount) throw new Error("Incomplete typed readout vector");
  }

  // Preflight without opening blobs: a pending last member shouldn't repeatedly transfer gigabytes across polls.
  for await (const _member of inspectedMembers(taxonomy)) { /* readiness only */ }
  const members: TaxonomyReportMember[] = [];
  const importedRuns: ImportedReportRun[] = [];
  const comparisonContexts: Record<string, unknown> = {};
  const contextVariants = new Map<string, Map<string, unknown>>();
  const recordedSources: unknown[] = [];
  const representedProfiles = new Map<string, ExperimentBaseline>();
  let retainedBytes = 0;
  let interactiveRetainedBytes = 0;
  let interactivePreparationError: string | undefined;
  const retainMember = (member: TaxonomyReportMember) => {
    retainedBytes += Buffer.byteLength(JSON.stringify(member));
    if (retainedBytes > REPORT_LIMITS.retainedBytes) throw new Error("Report exceeds the retained input byte limit");
    members.push(member);
  };
  const { baseline } = experimentSelections(execution);
  const comparisonEligible = taxonomyOutputEligibility(execution).comparison;
  for await (const { pair, request, exact, inspected } of inspectedMembers(taxonomy)) {
    const outcome = await memberOutcome(reader.storage, pair, inspected, taxonomy, experimentId, exact?.taxonomyAssessmentHistory ?? []);
    const run = outcome.state === "completed" && !request?.scenario
      ? outcome.result.run : taxonomyReportRun(pair.runId, pair.requestId, request);
    if (comparisonEligible && !interactivePreparationError && members.length < INTERACTIVE_REPORT_LIMITS.members) {
      try {
        const imported = exact ? interactiveAttempt(exact, run.profile.id, run.scenario.id) : undefined;
        const recordedSource = exact ? {
          request: { _id: pair.requestId, scenario: request?.scenario, profileId: request?.profileId,
            profileVersionId: request?.profileVersionId, taskPromptId: request?.taskPromptId,
            maxIterations: request?.maxIterations },
          attempts: [{ _id: exact._id, requestId: pair.requestId, status: exact.status,
            attemptNumber: exact.attemptNumber, outcome: exact.outcome, error: exact.error,
            startedAt: exact.startedAt, finishedAt: exact.finishedAt, tokenUsage: exact.tokenUsage,
            workerVersion: exact.workerVersion, turns: exact.turns }],
        } : undefined;
        // Unversioned MCP slugs cannot establish equal runtime configuration.
        const context = request?.workerType && request.model && request.agentVersion && !request.mcpServers?.length
          ? { workerType: request.workerType, model: request.model, agentVersion: request.agentVersion,
              reasoningEffort: request.reasoningEffort ?? null, agentsMdPromptId: request.agentsMdPromptId ?? null,
              personaInstructions: request.personaInstructions ?? null, skillRevisions: request.skillRevisions ?? [],
              codebaseRevisionId: request.codebaseRevisionId ?? null, resources: request.resources ?? [],
              extensions: request.extensions ?? [], recordedWorkerVersion: exact?.workerVersion ?? null }
          : { state: "recorded-context-incomplete", profileVersionId: run.profile.id };
        const contextKey = JSON.stringify(context);
        interactiveRetainedBytes += Buffer.byteLength(JSON.stringify({ imported, recordedSource, context })) +
          Buffer.byteLength(contextKey);
        if (interactiveRetainedBytes > REPORT_LIMITS.retainedBytes) {
          throw new Error("Interactive report exceeds the retained input byte limit");
        }
        if (request?.profileId && request.profileVersionId) {
          const { profileId, profileVersionId } = request;
          representedProfiles.set(JSON.stringify([profileId, profileVersionId]), { profileId, profileVersionId });
        }
        if (imported) importedRuns.push(imported);
        if (recordedSource) recordedSources.push(recordedSource);
        const variants = contextVariants.get(run.profile.id) ?? new Map<string, unknown>();
        variants.set(contextKey, context);
        contextVariants.set(run.profile.id, variants);
      } catch (error) {
        interactivePreparationError = (error instanceof Error ? error.message : String(error)).slice(0, 2048);
        importedRuns.length = 0;
        recordedSources.length = 0;
        representedProfiles.clear();
        contextVariants.clear();
      }
    } else if (members.length === INTERACTIVE_REPORT_LIMITS.members) {
      importedRuns.length = 0;
      recordedSources.length = 0;
      representedProfiles.clear();
      contextVariants.clear();
    }
    if (outcome.state === "completed") {
      // Historical results used request IDs as scenario IDs. Correct only grouping metadata,
      // never the evaluation's exact-input identities, hashes or assessments.
      const result = { ...outcome.result, run };
      retainMember({ requestId: pair.requestId, run, state: "completed", result,
        trajectories: exact?.turns?.flatMap(turn => turn.atifUrl ? [turn.atifUrl] : []) });
    } else {
      retainMember({ requestId: pair.requestId, run, ...outcome,
        trajectories: exact?.turns?.flatMap(turn => turn.atifUrl ? [turn.atifUrl] : []) });
    }
  }
  const normalized = await reader.taxonomy(projectId, taxonomy);
  for (const [profileVersionId, variants] of contextVariants) {
    // Same exact profile can have request overrides; disclose the discrepancy without nesting by population.
    comparisonContexts[profileVersionId] = variants.size === 1 ? variants.values().next().value
      : { state: "mixed-recorded-contexts", profileVersionId, contexts: [...variants.values()] };
  }
  const sourceOptions = {
    taxonomy: normalized, members,
    readResource: async (url: string, signal?: AbortSignal) => {
      await assertOwned();
      return readTaxonomyBytes(reader.storage, url, REPORT_LIMITS.resourceBytes, signal);
    },
  };
  const { json, markdown } = await generateTaxonomyReport({ ...sourceOptions, markdown: true });
  if (markdown === undefined) throw new Error("Taxonomy readout requires Markdown output");
  async function* content() { yield Buffer.from(json); }
  const jsonRef = await writeTaxonomyParts(reader.storage, prefix, generation, execution.requests.entryCount, content(), assertOwned);
  await assertOwned();

  const bytes = Buffer.from(markdown);
  if (bytes.length > L.markdownBytes) throw new Error("Typed readout Markdown exceeds the output byte limit");
  const markdownUrl = await reader.storage.uploadText(`${prefix}/readout.md`, markdown, "text/markdown; charset=utf-8");
  let interactive: TaxonomyInteractiveArtifact;
  if (!comparisonEligible || !baseline) {
    interactive = { status: "waiting", reason: "baseline-required" };
  } else if (members.length > INTERACTIVE_REPORT_LIMITS.members) {
    interactive = { status: "unavailable", reason: "population-limit", memberCount: members.length, limit: INTERACTIVE_REPORT_LIMITS.members };
  } else if (interactivePreparationError) {
    interactive = { status: "failed", error: interactivePreparationError };
  } else {
    try {
      // Freeze names and exact revision numbers into the artifact; file:// reports cannot consult a catalog.
      const profiles = new Map<string, ReportProfile>(members.map(({ run }) => [run.profile.id, run.profile]));
      const identities = [...representedProfiles.values()];
      if (new Set(identities.map(row => row.profileVersionId)).size !== identities.length) {
        throw new Error("Ambiguous profile version in interactive comparison");
      }
      for (const row of await reader.profileVersions(projectId, identities)) {
        profiles.set(row.profileVersionId, { id: row.profileVersionId, label: `${row.name} · revision ${row.version}`,
          metadata: { name: row.name, nameSource: row.nameSource, profileId: row.profileId, version: row.version } });
      }
      const complete = await generateScopeInteractiveReport({
        ...sourceOptions, title: "Scope taxonomy comparison", baselineProfileId: baseline.profileVersionId,
        profiles: [...profiles.values()], importedRuns, comparisonContexts,
        provenance: { projectId, experimentId, experimentExecutionId: job.experimentExecutionId,
          taxonomyRevisionId: taxonomy.taxonomyRevisionId, vectorFingerprint: job.vectorFingerprint,
          baseline, source_snapshot: { requests: recordedSources },
          source_contract: "Scope exact request/run vector; no inferred telemetry" },
      });
      const completeBytes = Buffer.from(complete.json);
      async function* completeContent() { yield completeBytes; }
      const artifactGeneration = randomUUID();
      const publication = await writeTaxonomyParts(reader.storage, `${prefix}/interactive`, artifactGeneration,
        members.length, completeContent(), assertOwned);
      interactive = { status: "done", schemaVersion: "taxonome/interactive-report/v1", generation: artifactGeneration,
        memberCount: members.length, contentIntegrity: { sizeBytes: completeBytes.length, sha256: taxonomySha256(completeBytes) },
        ...publication };
    } catch (error) {
      if (error instanceof Superseded) throw error;
      interactive = { status: "failed", error: (error instanceof Error ? error.message : String(error)).slice(0, 2048) };
    }
  }
  return { ...jsonRef, markdownUrl, markdownIntegrity: { sizeBytes: bytes.length, sha256: taxonomySha256(bytes) }, interactive };
}

/** At-least-once queue notices can only publish from an unexpired lease on the original generation. */
export async function processTaxonomyReadout(reader: Reader, job: TaxonomyReadoutJob): Promise<void> {
  const prefix = "execution.taxonomyReadout";
  const generation = {
    ...taxonomyExecutionFilter(job),
    [`${prefix}.claimToken`]: job.claimToken, [`${prefix}.status`]: "processing",
    [`${prefix}.experimentExecutionId`]: job.experimentExecutionId,
    [`${prefix}.taxonomyRevisionId`]: job.taxonomyRevisionId, [`${prefix}.vectorFingerprint`]: job.vectorFingerprint,
  };
  const now = new Date();
  const ownerToken = randomUUID();
  const lease = `${prefix}.leaseExpiresAt`;
  const claimed = await reader.experiments.findOneAndUpdate({
    ...generation, $or: [{ [lease]: { $exists: false } }, { [lease]: { $lte: now } }],
  }, { $set: { [`${prefix}.ownerToken`]: ownerToken, [lease]: new Date(now.getTime() + PROCESSING_LEASE_MS) } },
  { returnDocument: "after" });
  if (!claimed) return; // A duplicate, superseded or frozen job. Durable pending work is redispatched after lease expiry.

  const owned = () => ({ ...generation, [`${prefix}.ownerToken`]: ownerToken, [lease]: { $gt: new Date() } });
  const stop = startClaimRenewal(`typed-readout/${ownerToken}`, expiresAt =>
    reader.experiments.updateOne(owned(), { $max: { [lease]: expiresAt } }));
  const assertOwned = async () => {
    if (!await reader.experiments.findOne(owned(), { projection: { _id: 1 } })) throw new Superseded();
  };
  try {
    let outcome: ({ status: "done" } & Awaited<ReturnType<typeof stageReadout>>) | { status: "failed"; error: string };
    try {
      const path = `${job.experimentId}/executions/${job.experimentExecutionId}/taxonomy-readout/${job.claimToken}/${ownerToken}`;
      // Public part requests pin an artifact generation, not a database lease token.
      outcome = { status: "done" as const, ...await stageReadout(reader, job, claimed.execution, path, randomUUID(), assertOwned) };
    } catch (error) {
      if (error instanceof Superseded) return;
      if (error instanceof AwaitingTaxonomy && claimed.execution.taxonomyReadout &&
          Date.now() - claimed.execution.taxonomyReadout.updatedAt.getTime() < DEPENDENCY_TIMEOUT_MS) {
        // Sleep durably. A retry/reassignment races this release under the very same owner CAS.
        await reader.experiments.updateOne(owned(), {
          $set: { [lease]: new Date(Date.now() + 30_000) }, $unset: { [`${prefix}.ownerToken`]: "" },
        });
        return;
      }
      const message = error instanceof AwaitingTaxonomy ? "Timed out waiting for pinned Taxonome evaluations"
        : error instanceof Error ? error.message : String(error);
      outcome = { status: "failed", error: message.slice(0, 2048) };
    }
    const updatedAt = new Date();
    // A lost CAS is safe: neither artifacts nor failure details from this generation become visible.
    await reader.experiments.updateOne(owned(), {
      $set: { [prefix]: {
        ...outcome, updatedAt, experimentExecutionId: job.experimentExecutionId,
        taxonomyRevisionId: job.taxonomyRevisionId, vectorFingerprint: job.vectorFingerprint,
      }, "execution.updatedAt": updatedAt, updatedAt },
      $inc: { "execution.version": 1, stateVersion: 1 },
    });
  } finally { stop(); }
}
