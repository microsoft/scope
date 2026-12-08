// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { generateTaxonomyReport, REPORT_LIMITS, type TaxonomyReportOptions, type TaxonomyReportMember } from "taxonomy-engine";
import {
  PROCESSING_LEASE_MS, TAXONOMY_LIMITS as L, TaxonomyArtifactError, parseTaxonomyEvaluation,
  readTaxonomyEvaluation, startClaimRenewal, taxonomyExecutionFilter, taxonomySha256, withRetry,
  inspectTaxonomyMember, taxonomyReportRun, readTaxonomyBytes, type TaxonomyAttempt,
  type BlobStorage, type ExperimentCollections, type ExperimentDocument, type ExperimentRequestState,
  type ExperimentStore, type ExperimentTaxonomySelection, type RequestDocument, type RunHistoryDocument,
  type TaxonomyReadoutJob,
} from "shared";
import { writeTaxonomyParts } from "./taxonomy-part-writer.js";

type Member = Pick<ExperimentRequestState, "requestId" | "runId">;
type Storage = Pick<BlobStorage, "openBlobReadStream" | "uploadJsonStream" | "uploadText">;

interface Reader {
  experiments: ExperimentCollections["experiments"];
  store: Pick<ExperimentStore, "iterateExecutionRequestPages">;
  storage: Storage;
  taxonomy(projectId: string, pin: ExperimentTaxonomySelection): Promise<TaxonomyReportOptions["taxonomy"]>;
  requests(projectId: string, ids: string[]): Promise<(Pick<RequestDocument, "_id" | "run"> &
    Partial<Pick<RequestDocument, "scenario" | "taskPromptId" | "profileId" | "profileVersionId">>)[]>;
  history(projectId: string, pairs: readonly Member[]): Promise<RunHistoryDocument[]>;
}

class Superseded extends Error {}
class AwaitingTaxonomy extends Error {}
const DEPENDENCY_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** Only live attempts can be (re)armed. Never snapshot a pre-attach skip or an active producer as missing. */
function inspectMember(run: TaxonomyAttempt | undefined, live: boolean, pin: ExperimentTaxonomySelection, experimentId: string) {
  const outcome = inspectTaxonomyMember(run, live, pin, experimentId);
  if (outcome.state === "pending") throw new AwaitingTaxonomy("Waiting for pinned Taxonome evaluations");
  return outcome;
}

/** Reused immutable evaluations need the same request, run and taxonomy, not the original execution ID. */
async function memberOutcome(
  storage: Storage, pair: Member, inspected: ReturnType<typeof inspectMember>, pin: ExperimentTaxonomySelection,
  experimentId: string,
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
        !("experimentId" in metadata) || metadata.experimentId !== experimentId) {
      throw new TaxonomyArtifactError(409, "Taxonomy evaluation does not match the pinned member");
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

  async function* inspectedMembers(pin: ExperimentTaxonomySelection) {
    let seen = 0;
    for await (const page of reader.store.iterateExecutionRequestPages(job, L.page)) {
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
        const exact = live ? run : history.get(pair.runId);
        yield { pair, request: current.get(pair.requestId), exact: exact?._id === pair.runId ? exact : undefined,
          inspected: inspectMember(exact?._id === pair.runId ? exact : undefined, live, pin, experimentId) };
      }
    }
    if (seen !== execution.requests.entryCount) throw new Error("Incomplete typed readout vector");
  }

  // Preflight without opening blobs: a pending last member shouldn't repeatedly transfer gigabytes across polls.
  for await (const _member of inspectedMembers(taxonomy)) { /* readiness only */ }
  const members: TaxonomyReportMember[] = [];
  let retainedBytes = 0;
  for await (const { pair, request, exact, inspected } of inspectedMembers(taxonomy)) {
    const outcome = await memberOutcome(reader.storage, pair, inspected, taxonomy, experimentId);
    const run = outcome.state === "completed" && !request?.scenario
      ? outcome.result.run : taxonomyReportRun(pair.runId, pair.requestId, request);
    if (outcome.state === "completed") {
      // Historical results used request IDs as scenario IDs. Correct only grouping metadata,
      // never the evaluation's exact-input identities, hashes or assessments.
      const result = { ...outcome.result, run };
      retainedBytes += Buffer.byteLength(JSON.stringify(result));
      if (retainedBytes > REPORT_LIMITS.retainedBytes) throw new Error("Report exceeds the retained input byte limit");
      members.push({ requestId: pair.requestId, run, state: "completed", result,
        trajectories: exact?.turns?.flatMap(turn => turn.atifUrl ? [turn.atifUrl] : []) });
    } else {
      members.push({ requestId: pair.requestId, run, ...outcome });
    }
  }
  const normalized = await reader.taxonomy(projectId, taxonomy);
  const { json, markdown } = await generateTaxonomyReport({
    taxonomy: normalized, members,
    readResource: async (url, signal) => {
      await assertOwned();
      return readTaxonomyBytes(reader.storage, url, REPORT_LIMITS.resourceBytes, signal);
    },
  });
  async function* content() { yield Buffer.from(json); }
  const jsonRef = await writeTaxonomyParts(reader.storage, prefix, generation, execution.requests.entryCount, content(), assertOwned);
  await assertOwned();

  const bytes = Buffer.from(markdown);
  if (bytes.length > L.markdownBytes) throw new Error("Typed readout Markdown exceeds the output byte limit");
  const markdownUrl = await reader.storage.uploadText(`${prefix}/readout.md`, markdown, "text/markdown; charset=utf-8");
  return { ...jsonRef, markdownUrl, markdownIntegrity: { sizeBytes: bytes.length, sha256: taxonomySha256(bytes) } };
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
