// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { normalizePinnedAgentBehaviorTaxonomy } from "ax-taxonomy";
import {
  evaluate,
  createInputIdentity,
  canonicalJsonSha256,
  elementReuseKey,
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
import { readHandlerDocument, taxonomyReportRun } from "shared";
import { resolveTaxonomeModel } from "../taxonomy-config.js";
import { loadWholeRunAtif } from "../whole-run-atif.js";

import { finishPublishedReplay, publicationIdentity, publishAssessment, uploadAssessment } from "../assessment-publication.js";
import { assembleAssessment } from "../assessment-assembly.js";

interface PromptExecutorLease {
  executor?: PromptExecutor;
  close(): Promise<void>;
}

export type PromptExecutorFactory = ((
  hasPromptElements: boolean,
) => Promise<PromptExecutorLease>) & {
  /** Omit for custom executors whose effective production inputs cannot be fingerprinted. */
  reuseModel?: () => string;
};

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
  const factory = async (hasPromptElements: boolean): Promise<PromptExecutorLease> => {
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
  return Object.assign(factory, { reuseModel: () => resolveTaxonomeModel(dependencies.environment) });
}

const defaultPromptExecutorFactory = createPromptExecutorFactory();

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
      const generation = publicationIdentity(request, message, this.version, "no-atif");
      if (await finishPublishedReplay(ctx, request, generation.assessmentId, this.version)) return;
      // ATIF completed without a trajectory (e.g. auth_failed). This is
      // terminal for this pin, not a model failure or a missing blob.
      await publishAssessment(ctx, request, { ...generation, assessedAt: new Date(), outcome: "not-evaluable", reason: "no-atif" }, this.version);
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
    const { atif, provenance } = await loadWholeRunAtif(request, request.run, taxonomy, ctx.blobStorage);

    const inputSha256 = createInputIdentity(atif).sha256;
    const model = this.executorFactory.reuseModel?.();
    const keys = new Map(taxonomy.elements.map(element => [element.id, elementReuseKey(taxonomy, element,
      taxonomy.elementRevisionIds.get(element.id)!, inputSha256, model)]));
    const generation = publicationIdentity(request, message, this.version, canonicalJsonSha256([inputSha256, [...keys]]));
    if (await finishPublishedReplay(ctx, request, generation.assessmentId, this.version)) return;
    const prefix = `${message.requestId}/runs/${message.runId}/taxonomy-evaluation/${ctx.claimId}`;
    let lease: PromptExecutorLease | undefined;
    try {
      const { results, assessment } = await assembleAssessment({ request, ctx, generation, taxonomy, atif, inputSha256, prefix,
        keys, model, execute: async ids => {
          const needsPrompt = ids.some(id => taxonomy.elementById.get(id)?.implementation.type === "prompt");
          if (!lease || (needsPrompt && !lease.executor)) {
            await lease?.close();
            lease = await this.executorFactory(needsPrompt);
          }
          return evaluate({ atif, taxonomy, atif_provenance: provenance }, ids, lease.executor, undefined,
            { requestId: message.requestId, runId: message.runId });
        } });
      const result = taxonomyRunResultSchema.parse({
        run: taxonomyReportRun(message.runId, message.requestId, request),
        results,
        metadata: {
          assessment, projectId: request.projectId,
          producer: { handlerId: "pp-taxonomy", version: this.version,
            ...(model && { promptProvider: "copilot-sdk", requestedModel: model }) },
          wholeRunInput: { sha256: inputSha256, provenanceSha256: canonicalJsonSha256(provenance), atif, provenance },
          requestId: message.requestId,
          runId: message.runId,
          experimentId: request.experimentId,
          experimentExecutionId: selection.experimentExecutionId,
          taxonomyRevisionId: taxonomyRevision._id,
          taxonomyRef: taxonomyRevision.ref,
        },
      });
      const resultRef = await uploadAssessment(ctx, `${prefix}/result.json.gz`, result, selection.taxonomyRevisionId);
      await publishAssessment(ctx, request, { ...generation, assessedAt: new Date(), outcome: "completed", result: resultRef, inputSha256 }, this.version);
    } finally {
      await lease?.close();
    }
  }
}
