// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { normalizePinnedAgentBehaviorTaxonomy } from "ax-taxonomy";
import {
  evaluate,
  parseScopeAtif,
  taxonomyRunResultSchema,
  type PromptExecutor,
} from "taxonomy-engine";
import {
  copilotAI,
  openCopilotTransport,
  taxonomyPromptExecutor,
  type OpenCopilotTransportOptions,
  type CopilotTransport,
} from "taxonomy-engine/copilot";
import type {
  TaxonomyElementRevisionDocument,
  TaxonomyRevisionDocument,
} from "shared";
import type {
  HandlerContext,
  PostProcessHandler,
  PostProcessorMessage,
} from "../types.js";
import { readHandlerDocument } from "shared";
import { resolveTaxonomeModel } from "../taxonomy-config.js";

const gzipAsync = promisify(gzip);
const RUN_RESULT_SCHEMA_VERSION = "scope/taxonomy-run-result/v1";

interface PromptExecutorLease {
  executor?: PromptExecutor;
  close(): Promise<void>;
}

export type PromptExecutorFactory = (
  hasPromptElements: boolean,
) => Promise<PromptExecutorLease>;

export interface PromptExecutorFactoryDependencies {
  /** Environment containing only dedicated post-processor configuration. */
  environment?: NodeJS.ProcessEnv;
  /** Injectable isolated transport factory for offline tests. */
  openTransport?: (
    model: string,
    options: OpenCopilotTransportOptions,
  ) => Promise<CopilotTransport>;
}

/** Builds the lazy production executor without consulting coding-run settings. */
export function createPromptExecutorFactory(
  dependencies: PromptExecutorFactoryDependencies = {},
): PromptExecutorFactory {
  return async (hasPromptElements): Promise<PromptExecutorLease> => {
    if (!hasPromptElements) {
      return { close: async () => undefined };
    }

    const model = resolveTaxonomeModel(dependencies.environment);
    const transport = await (
      dependencies.openTransport ??
      ((configuredModel, options) =>
        openCopilotTransport(configuredModel, undefined, options))
    )(model, { reasoningEffort: false });
    return {
      executor: taxonomyPromptExecutor(copilotAI(transport, model)),
      close: () => transport.close(),
    };
  };
}

const defaultPromptExecutorFactory = createPromptExecutorFactory();

function mergeAtif(values: unknown[]): unknown {
  if (values.length === 1) return values[0];
  const documents = values.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("ATIF artifact must be a JSON object");
    }
    return value as Record<string, unknown>;
  });
  const first = structuredClone(documents[0]!);
  first.steps = documents.flatMap((document) =>
    Array.isArray(document.steps) ? document.steps : [],
  );
  return first;
}

/** Evaluates one exact run with one exact pinned taxonomy revision. */
export class TaxonomeHandler implements PostProcessHandler {
  readonly type = "taxonomy";
  readonly version: number;
  readonly autoBackfill: boolean;

  constructor(
    private readonly executorFactory: PromptExecutorFactory =
      defaultPromptExecutorFactory,
  ) {
    const metadata = readHandlerDocument(new URL("../../handler.taxonome.yaml", import.meta.url));
    if (metadata.selector !== this.type) throw new Error(`Taxonome handler cannot execute selector '${metadata.selector}'`);
    this.version = metadata.version;
    this.autoBackfill = metadata.autoBackfill;
  }

  async process(
    message: PostProcessorMessage,
    ctx: HandlerContext,
  ): Promise<void> {
    const request = await ctx.collection.findOne(ctx.ownerFilter);
    if (!request?.run || request.run._id !== message.runId) {
      throw new Error("Exact run no longer exists");
    }
    const selection = request.run.taxonomyTarget;
    if (!selection || !request.experimentId || selection.experimentId !== request.experimentId) {
      throw new Error("Exact run has no published Taxonome target");
    }
    if (!ctx.db) {
      throw new Error("Taxonome handler requires database context");
    }

    const atifUrls = (request.run.turns ?? [])
      .map((turn) => turn.atifUrl)
      .filter((url): url is string => Boolean(url));
    if (atifUrls.length === 0) {
      // ATIF completed without a trajectory (e.g. auth_failed). This is
      // terminal for this pin, not a model failure or a missing blob.
      const publication = await ctx.collection.updateOne(ctx.ownerFilter, {
        $set: { "run.taxonomyNotEvaluable": { taxonomyRevisionId: selection.taxonomyRevisionId, reason: "no-atif" } },
        $unset: { "run.taxonomyEvaluation": "" },
      });
      if (!publication.matchedCount) throw new Error("Taxonomy evaluation claim became stale before publication");
      return;
    }
    const taxonomyRevision = await ctx.db
      .collection<TaxonomyRevisionDocument>("taxonomy-revisions")
      .findOne({
        _id: selection.taxonomyRevisionId,
        projectId: request.projectId,
        ref: selection.ref,
        contentSha256: selection.contentSha256,
      });
    if (!taxonomyRevision) {
      throw new Error("Pinned taxonomy revision integrity check failed");
    }

    const refs = taxonomyRevision.elements.flatMap(element => "ref" in element ? [element.ref] : []);
    const elements = await ctx.db.collection<TaxonomyElementRevisionDocument>("taxonomy-element-revisions")
      .find({ projectId: request.projectId, ref: { $in: refs } }).toArray();
    const taxonomy = normalizePinnedAgentBehaviorTaxonomy(taxonomyRevision, elements);
    const atifDocuments = await Promise.all(
      atifUrls.map((url) => ctx.blobStorage.downloadJson(url)),
    );
    const atif = parseScopeAtif(mergeAtif(atifDocuments), {
      label: `${message.requestId}/${message.runId}`,
    });

    const lease = await this.executorFactory(
      taxonomy.elements.some((element) => element.implementation.type === "prompt"),
    );
    try {
      const results = await evaluate(
        { atif, taxonomy },
        taxonomy.elements.map((element) => element.id),
        lease.executor,
        undefined,
        { requestId: message.requestId, runId: message.runId },
      );
      const scenario = request.scenario;
      const result = taxonomyRunResultSchema.parse({
        run: {
          id: message.runId,
          scenario: {
            id: message.requestId,
            label: "Scope scenario",
            ...(scenario.task ? { task: scenario.task } : {}),
          },
          profile: {
            id: request.profileId ?? "unprofiled",
            label: request.profileId ?? "Unprofiled",
          },
        },
        results,
        metadata: {
          requestId: message.requestId,
          runId: message.runId,
          experimentId: request.experimentId,
          experimentExecutionId: selection.experimentExecutionId,
          taxonomyRevisionId: taxonomyRevision._id,
          taxonomyRef: taxonomyRevision.ref,
        },
      });
      const json = Buffer.from(JSON.stringify(result), "utf8");
      const compressed = await gzipAsync(json);
      const contentSha256 = createHash("sha256").update(json).digest("hex");
      const blobName =
        `${message.requestId}/runs/${message.runId}/taxonomy-evaluation/` +
        `${ctx.claimId}/result.json.gz`;
      const url = await ctx.blobStorage.uploadBuffer(
        blobName,
        compressed,
        "application/json",
        "gzip",
      );
      const publication = await ctx.collection.updateOne(
        ctx.ownerFilter,
        {
          $set: {
            "run.taxonomyEvaluation": {
              taxonomyRevisionId: selection.taxonomyRevisionId,
              url,
              schemaVersion: RUN_RESULT_SCHEMA_VERSION,
              contentSha256,
              sizeBytes: json.byteLength,
            },
            $unset: { "run.taxonomyNotEvaluable": "" },
          },
        },
      );
      if (publication.matchedCount !== 1) {
        throw new Error("Taxonomy evaluation claim became stale before publication");
      }
    } finally {
      await lease.close();
    }
  }
}
