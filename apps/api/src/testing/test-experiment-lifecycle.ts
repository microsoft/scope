// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { gunzipSync } from "node:zlib";
import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import type { Document } from "mongodb";
import { vi } from "vitest";
import { normalizePinnedAgentBehaviorTaxonomy } from "ax-taxonomy";
import { ExperimentStore, FixedPayloadStore, readExactProfileVersions, taxonomyContentSha256, type ExperimentDocument, type HandlerServiceDocument } from "shared";
import type { PromptExecutor } from "taxonomy-engine";
import { HandlerDispatcher } from "../../../scheduler/src/handler-dispatcher.js";
import { TaxonomeHandler } from "../../../workers/post-processor/src/handlers/taxonome-handler.js";
import { processTaxonomyReadout } from "../../../workers/readout/src/taxonomy-readout.js";
import { ExperimentCoordinator } from "../experiment-coordinator.js";
import { registerExperimentsRoutes } from "../routes/experiments.js";
import { scheduleInitialTaxonomyReadout } from "../taxonomy-readout-scheduler.js";
import type { RouteContext } from "../route-context.js";
import { collection } from "./test-experiment-collection.js";

export const profile = (profileId: string) => ({ profileId, profileVersionId: `${profileId}@1` });
export const scenario = { task: "Assess this trace.", criteria: [] };
export const config = (profileId?: string) => ({ maxIterations: 1, scenario, ...(profileId ? { profileId } : { workerType: "coder" }) });
export const pair = (requestId: string, runId = `run:${requestId}`) => ({ requestId, runId });

/** Storage-only substitution: matrix vectors have at most four members; production checks disk-backed paging separately. */
export function useInlineFixturePages() {
  return vi.spyOn(FixedPayloadStore.prototype, "iterateRequestPages").mockImplementation(async function* (_identity, payload, _hash, limit) {
    if (payload.storage !== "inline") throw new Error("Unexpected chunked test vector");
    for (let i = 0; i < payload.entries.length; i += limit) yield payload.entries.slice(i, i + limit);
  });
}

function catalog(projectId: string) {
  const element = (id: string, revision: number) => {
    const content = { schema_version: "scope/taxonomy/v1", id, label: id,
      implementation: { type: "prompt", prompt: `Check ${id}, version ${revision}.` },
      preconditions: { requires_task: false, requires_recorded_discovery: false, requires_complete_trajectory: false },
      output: { evidence_roles: { event: { type: "atif.step", description: "Exact step", max: 1 } } } };
    return { ...content, _id: `${projectId}:${id}-r${revision}`, projectId, ref: `${id}@r${revision}`, revision,
      contentSha256: taxonomyContentSha256(content), createdAt: new Date(0) };
  };
  const elements = [element("shared", 1), element("changing", 1), element("changing", 2)];
  const revisionFor = (id: string, revision: number, changing: number, recordId: string) => {
    const content = { schema_version: "scope/taxonomy/v1", id, version: `1.0.${revision}`,
      surfaces: [{ id: "tools", label: "Tools" }], elements: [{ ref: "shared@r1" }, { ref: `changing@r${changing}` }] };
    return { ...content, _id: `${projectId}:${recordId}`, projectId, ref: `${id}@r${revision}`, revision,
      contentSha256: taxonomyContentSha256(content), createdAt: new Date(0) };
  };
  // A distinct taxonomy shares the unchanged element but selects the other revision of 'changing'.
  return { elements, revisions: [
    revisionFor("ax-taxonomy", 1, 1, "pin1"), revisionFor("ax-taxonomy", 2, 2, "pin2"),
    revisionFor("another-taxonomy", 1, 2, "another-pin"),
  ] };
}

/** Drive the actual validated routes without opening an HTTP listener. */
type RouteHandler = (req: Document, res: Document, next: (error: unknown) => never) => Promise<void>;
export function lifecycleFixture() {
  const projectId = "p";
  const handlers = new Map<string, RouteHandler>();
  const app = Object.fromEntries(["get", "post", "put", "delete"].map(method => [
    method, (path: string, fn: RouteHandler) => handlers.set(`${method}:${path}`, fn),
  ]));
  const api = async (method: string, path: string, body: Document, id = "", project = projectId) => {
    const handler = handlers.get(`${method}:/api/v1/experiments${path}`);
    if (!handler) throw new Error(`Unknown fixture route ${method} ${path}`);
    const output = { status: 200, body: {} as Document };
    const response = { status(n: number) { output.status = n; return this; }, json(value: Document) { output.body = value; } };
    await handler({ body, params: { id }, query: { projectId: project } }, response, error => { throw error; });
    return output;
  };

  const made: ReturnType<typeof pair>[] = [];
  const stored = new Map<string, Buffer>();
  const bytes = (url: string) => { const data = stored.get(url); if (!data) throw new Error(`Missing fixture blob ${url}`); return data; };
  const storage = {
    getLogsBlobUrl: (path: string) => { const [q, , r] = path.split("/"); made.push(pair(q, r)); return path; },
    downloadJson: async (url: string): Promise<unknown> => JSON.parse(bytes(url).toString()),
    openBlobReadStream: async (url: string) => ({ body: Readable.from([bytes(url)]), contentLength: bytes(url).length }),
    uploadBuffer: async (url: string, data: Buffer) => { stored.set(url, data); return url; },
    uploadJsonStream: async (url: string, body: Readable) => { stored.set(url, await buffer(body)); return url; },
    uploadText: async (url: string, text: string) => { stored.set(url, Buffer.from(text)); return url; },
  };
  // Only the coder and ATIF producer are simulated. Record the original IDs, a stable exact input and an ATIF claim.
  const finishCoding = (row: Document) => {
    const run = row.run;
    const atifUrl = `https://fixture.invalid/${run._id}/atif.json`;
    stored.set(atifUrl, Buffer.from(JSON.stringify({
      schema_version: "ATIF-v1.7", session_id: run._id, agent: { name: "fixture", version: "1" },
      steps: [{ step_id: 1, source: "user", message: scenario.task }, { step_id: 2, source: "agent", message: "Finished" }],
    })));
    Object.assign(run, { status: "done", outcome: "succeeded", turns: [{ iteration: 1, atifUrl }],
      reportsTriggeredAt: new Date(1), handlerStatus: { ...run.handlerStatus, "pp-atif": { status: "done", version: 1, claimId: "atif", updatedAt: new Date() } } });
  };
  const initial = ["old-P", "old-Q", "extra"].map((_id, i) => {
    const row = { _id, projectId, ...profile(i === 0 ? "P" : "Q"), scenario, taskPromptId: "task",
      workerType: "coder", model: "fixture", agentVersion: "v1", run: { _id: `run:${_id}`, attemptNumber: 1 } };
    finishCoding(row);
    return row;
  });
  const requests = collection(initial);
  const stores = { requests, experiments: collection(), executions: collection(), chunks: collection(), services: collection([
    { _id: "pp-atif", type: "post-process-handler", version: 1, autoBackfill: true, dependsOn: [], queue: "post", selector: "atif" },
    { _id: "pp-taxonomy", type: "post-process-handler", version: 3, autoBackfill: false, dependsOn: ["pp-atif"], queue: "post", selector: "taxonomy" },
    { _id: "dag-report-cutover", finishedAtFrom: new Date(1) },
  ]) };
  const intents = collection();
  const history = collection();
  const catalogs = [catalog(projectId), catalog("other")];
  const revisions = collection(catalogs.flatMap(c => c.revisions));
  const elements = collection(catalogs.flatMap(c => c.elements));
  const profiles = collection(["P", "Q"].map(_id => ({ _id, name: _id, projectId, latestVersion: 1 })));
  const profileVersions = collection(profiles.rows.map(p => ({
    _id: `${p._id}@1`, profileId: p._id, projectId, workerType: "coder", model: "fixture", version: 1, createdAt: new Date(0),
  })));
  const db = { collection: (name: string) => {
    switch (name) {
      case "profiles": return profiles;
      case "profile-versions": return profileVersions;
      case "services": return stores.services;
      case "experiment-creation-intents": return intents;
      case "taxonomy-revisions": return revisions;
      case "taxonomy-element-revisions": return elements;
      default: throw new Error(`Unknown fixture collection: ${name}`);
    }
  } };
  const ctx = { app, registry: new OpenAPIRegistry(), db, blobStorage: storage, requestCollection: requests,
    experimentCollection: stores.experiments, experimentChunksCollection: stores.chunks, experimentExecutionsCollection: stores.executions,
    runsCollection: history, featureFlagCollection: collection([{ key: "taxonome", enabled: true }]),
    profileCollection: profiles, profileVersionCollection: profileVersions,
    taskPromptStore: { findOrCreate: async () => ({ _id: "task" }) }, modelCollection: collection(),
    agentCollection: collection([{ _id: "coder", available: true, supportedModels: ["fixture"], defaultModel: "fixture",
      versions: [{ agentVersion: "v1", queueName: "queue-coder", status: "active", createdAt: new Date(0) }] }]),
    taxonomyRevisionStore: { getByRef: (projectId: string, ref: string) => revisions.findOne({ projectId, ref }) },
    taxonomyElementRevisionStore: { getByRefs: (projectId: string, refs: string[]) => elements.find({ projectId, ref: { $in: refs } }).toArray() },
  } as unknown as RouteContext;
  registerExperimentsRoutes(ctx);
  const store = new ExperimentStore(stores as never);
  const coordinator = new ExperimentCoordinator(stores as never);
  const root = (): ExperimentDocument => stores.experiments.rows[0] as ExperimentDocument;
  const writes = () => [intents, requests, stores.experiments, stores.chunks, stores.executions].reduce((sum, c) =>
    sum + [c.writes, c.findOneAndUpdate, c.updateMany, c.insertMany, c.insertOne, c.deleteMany, c.deleteOne]
      .reduce((n, fn) => n + fn.mock.calls.length, 0), 0);

  /** Drain actual arming, dispatch, element assembly/reuse, initial summary scheduling and comparison generation. */
  const runWork = async () => {
    const coded: string[] = [], assessed: string[] = [], reused: string[] = [];
    if (!root()) return { coded, assessed, reused, summary: false, comparison: false };
    for (const row of requests.rows) {
      if (row.run.status === "pending" && row.experimentFinalizedAt) { coded.push(row._id); finishCoding(row); }
    }
    await coordinator.reconcile(projectId, root()._id);
    const messages: Document[] = [];
    const scheduler = new HandlerDispatcher(stores.requests as never, db as never, () => ({
      createIfNotExists: async () => undefined,
      sendMessage: async (encoded: string) => { messages.push(JSON.parse(Buffer.from(encoded, "base64").toString())); },
    }) as never);
    scheduler.start();
    await scheduler.stop();
    for (const message of messages) {
      if (message.type !== "taxonomy") throw new Error(`Unexpected queued handler ${message.type}`);
      const { requestId, runId, dispatchId: claimId } = message;
      const executor: PromptExecutor = { evaluate: async element => {
        assessed.push(`${requestId}:${element.id}`);
        return { status: "succeeded", attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }],
          candidate: { state: "completed", observed: false, reason: "The fixture contains no recorded occurrence." } };
      } };
      const worker = new TaxonomeHandler(Object.assign(async () => ({ executor, close: async () => undefined }), { reuseModel: () => "fixture" }));
      await worker.process(message as never, { db, blobStorage: storage, collection: requests, claimId,
        ownerFilter: { _id: requestId, "run._id": runId, "run.handlerStatus.pp-taxonomy.dispatchId": claimId }, log: async () => undefined } as never);
      const published = await requests.findOne({ _id: requestId });
      const bundle: { metadata: { assessment: { elements: { elementId: string; reused: boolean }[] } } } =
        JSON.parse(gunzipSync(bytes(published!.run.taxonomyEvaluation.url)).toString());
      reused.push(...bundle.metadata.assessment.elements.filter(e => e.reused).map(e => `${requestId}:${e.elementId}`));
    }
    await coordinator.reconcile(projectId, root()._id);
    const atifHandler = async () => await ctx.db.collection<HandlerServiceDocument>("services").findOne({
      _id: "pp-atif", type: "post-process-handler",
    }) ?? undefined;
    const job = await scheduleInitialTaxonomyReadout(stores as never, requests as never, history as never, projectId, root()._id, await atifHandler());
    if (job) {
      await processTaxonomyReadout({ experiments: stores.experiments as never, store, storage: storage as never,
        atifHandler, profileVersions: (p, selections) => readExactProfileVersions(ctx.db, p, selections),
        requests: async (p, ids) => requests.find({ projectId: p, _id: { $in: ids } }).toArray() as never,
        history: async () => [], taxonomy: async (p, pin) => {
          const revision = await revisions.findOne({ projectId: p, _id: pin.taxonomyRevisionId });
          const rows = await elements.find({ projectId: p, ref: { $in: revision!.elements.map((e: {ref:string}) => e.ref) } }).toArray();
          return normalizePinnedAgentBehaviorTaxonomy(revision as never, rows as never);
        },
      }, job);
      const ref = root().execution.taxonomyReadout;
      if (ref?.status !== "done" || ref.interactive?.status === "failed") throw new Error(JSON.stringify(ref));
    }
    return { coded, assessed, reused, summary: Boolean(job), comparison: Boolean(job && root().execution.taxonomyReadout?.interactive?.status === "done") };
  };
  return { api, root, requests, stores, intents, made, writes, runWork, ctx, stored };
}
