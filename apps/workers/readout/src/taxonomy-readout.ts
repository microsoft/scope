// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import {
  PROCESSING_LEASE_MS, TAXONOMY_LIMITS as L, TaxonomyArtifactError, parseTaxonomyEvaluation,
  readTaxonomyEvaluation, startClaimRenewal, taxonomyExecutionFilter, taxonomySha256, withRetry,
  type BlobStorage, type ExperimentCollections, type ExperimentDocument, type ExperimentRequestState,
  type ExperimentStore, type ExperimentTaxonomySelection, type RequestDocument, type RunHistoryDocument,
  type RunState, type TaxonomyReadoutJob,
} from "shared";
import { writeTaxonomyParts } from "./taxonomy-part-writer.js";

type Member = Pick<ExperimentRequestState, "requestId" | "runId">;
type Storage = Pick<BlobStorage, "openBlobReadStream" | "uploadJsonStream" | "uploadText">;
type Attempts = Pick<RunState, "_id" | "taxonomyTarget" | "taxonomyEvaluation" | "taxonomyNotEvaluable" | "handlerStatus">;

interface Reader {
  experiments: ExperimentCollections["experiments"];
  store: Pick<ExperimentStore, "iterateExecutionRequestPages">;
  storage: Storage;
  requests(projectId: string, ids: string[]): Promise<Pick<RequestDocument, "_id" | "run">[]>;
  history(projectId: string, pairs: readonly Member[]): Promise<RunHistoryDocument[]>;
}

class Superseded extends Error {}
class AwaitingTaxonomy extends Error {}
const DEPENDENCY_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** Untrusted identities are represented as text, never as active Markdown or HTML. */
function markdownText(value: string): string {
  return value.replace(/[^\p{L}\p{N} ._-]/gu, c => `&#${c.codePointAt(0)};`);
}

/** Only live attempts can be (re)armed. Never snapshot a pre-attach skip or an active producer as missing. */
function inspectMember(run: Attempts | undefined, live: boolean, pin: ExperimentTaxonomySelection, experimentId: string) {
  if (!run) return { state: "missing" } as const;
  const handler = run.handlerStatus?.["pp-taxonomy"];
  if (handler?.status === "done") {
    if (run.taxonomyNotEvaluable?.taxonomyRevisionId === pin.taxonomyRevisionId) {
      return { state: "not-evaluable", reason: run.taxonomyNotEvaluable.reason } as const;
    }
    if (run.taxonomyEvaluation?.taxonomyRevisionId === pin.taxonomyRevisionId) {
      return { state: "completed", ref: run.taxonomyEvaluation } as const;
    }
  }
  const target = run.taxonomyTarget;
  if (handler?.status === "failed" && target?.taxonomyRevisionId === pin.taxonomyRevisionId &&
      target.experimentId === experimentId && handler.taxonomyExecutionId === target.experimentExecutionId) {
    return { state: "runtime-failure", error: handler.error?.slice(0, 2048) } as const;
  }
  const atif = run.handlerStatus?.["pp-atif"];
  if (atif?.status === "failed") return { state: "runtime-failure", error: atif.error?.slice(0, 2048) ?? "ATIF failed" } as const;
  if (live) throw new AwaitingTaxonomy("Waiting for pinned Taxonome evaluations");
  return { state: "missing" } as const;
}

/** Reused immutable evaluations need the same request, run and taxonomy, not the original execution ID. */
async function memberOutcome(
  storage: Storage, pair: Member, inspected: ReturnType<typeof inspectMember>, pin: ExperimentTaxonomySelection,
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
        !("taxonomyRef" in metadata) || metadata.taxonomyRef !== pin.ref) {
      throw new TaxonomyArtifactError(409, "Taxonomy evaluation does not match the pinned member");
    }
    // Embed verified JSON without reserializing the whole member into another, potentially
    // larger buffer. In valid JSON literal CR/LF can only be insignificant whitespace.
    if (bytes.includes(10) || bytes.includes(13)) {
      for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10 || bytes[i] === 13) bytes[i] = 32;
    }
    return { state: "completed", resultBytes: bytes } as const;
  } catch (error) {
    // Invalid evidence remains visible for this exact position. Resource/transport failures fail the generation.
    if (error instanceof TaxonomyArtifactError && error.status === 409) return { state: "runtime-failure", error: error.message };
    throw error;
  }
}

/** Preserve the original JSON view's UTF-8 replacement semantics without re-encoding an entire member. */
function* jsonBytes(bytes: Buffer) {
  if (isUtf8(bytes)) { yield bytes; return; }
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const blockBytes = 64 * 1024;
  for (let i = 0; i < bytes.length; i += blockBytes) {
    yield Buffer.from(decoder.decode(bytes.subarray(i, i + blockBytes), { stream: true }));
  }
  yield Buffer.from(decoder.decode());
}

/** Stream the verified vector in order; hold one page of projections, one result and a bounded Markdown preview. */
async function stageReadout(
  reader: Reader, job: TaxonomyReadoutJob, execution: ExperimentDocument["execution"], prefix: string, generation: string,
  assertOwned: () => Promise<void>,
) {
  const taxonomy = execution.taxonomy;
  if (!taxonomy || taxonomy.taxonomyRevisionId !== job.taxonomyRevisionId || execution.requests.entryCount > L.members) {
    throw new Error("Invalid taxonomy pin or member count for typed readout");
  }
  const { projectId, experimentId, experimentExecutionId } = job;
  const header = { schemaVersion: "scope/taxonomy-experiment-readout/v1", projectId, experimentId,
    experimentExecutionId, taxonomy, generatedAt: new Date().toISOString() };
  const counts = new Map<string, number>();
  const preview: string[] = [];
  let members = 0;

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
      const archived = page.filter(ref => current.has(ref.requestId) && current.get(ref.requestId)?.run?._id !== ref.runId);
      const history = new Map((archived.length ? await withRetry(() => reader.history(projectId, archived)) : [])
        .map(row => [row.requestId, row]));

      for (const pair of page) {
        const run = current.get(pair.requestId)?.run;
        const live = run?._id === pair.runId;
        const exact = live ? run : history.get(pair.requestId);
        yield { pair, inspected: inspectMember(exact?._id === pair.runId ? exact : undefined, live, pin, experimentId) };
      }
    }
    if (seen !== execution.requests.entryCount) throw new Error("Incomplete typed readout vector");
  }

  // Preflight without opening blobs: a pending last member shouldn't repeatedly transfer gigabytes across polls.
  for await (const _member of inspectedMembers(taxonomy)) { /* readiness only */ }
  async function* json(pin: ExperimentTaxonomySelection) {
    yield Buffer.from(`${JSON.stringify(header).slice(0, -1)},"runs":[\n`);
    for await (const { pair, inspected } of inspectedMembers(pin)) {
      const outcome = await memberOutcome(reader.storage, pair, inspected, pin);
      counts.set(outcome.state, (counts.get(outcome.state) ?? 0) + 1);
      if (preview.length < 32) preview.push(`| ${markdownText(pair.requestId)} | ${markdownText(pair.runId)} | ${outcome.state} |`);
      const separator = members++ ? ",\n" : "";
      if ("resultBytes" in outcome && outcome.resultBytes) {
        yield Buffer.from(`${separator}${JSON.stringify({ ...pair, state: outcome.state }).slice(0, -1)},"result":`);
        yield* jsonBytes(outcome.resultBytes);
        yield Buffer.from("}");
      } else {
        yield Buffer.from(`${separator}${JSON.stringify({ ...pair, ...outcome })}`);
      }
    }
    yield Buffer.from("\n]}");
  }
  const jsonRef = await writeTaxonomyParts(reader.storage, prefix, generation, execution.requests.entryCount, json(taxonomy), assertOwned);
  await assertOwned();

  const markdown = [
    "# Taxonome readout", "", `- Experiment: ${markdownText(experimentId)}`, `- Execution: ${markdownText(experimentExecutionId)}`,
    `- Taxonomy: ${markdownText(taxonomy.ref)}`, `- Runs: ${members}`, "", "## States", "",
    ...Array.from(counts, ([state, count]) => `- ${state}: ${count}`), "", `## Exact runs (${preview.length} of ${members})`,
    "", "| Request | Run | State |", "|---|---|---|", ...preview, "",
  ].join("\n");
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
