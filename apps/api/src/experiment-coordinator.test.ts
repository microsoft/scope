// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFileSync } from "node:fs";
import type { Collection, Document } from "mongodb";
import { parse as parseYaml } from "yaml";
import {
  EXPERIMENT_STORAGE_PROFILE_VERSION,
  ExperimentStore,
  FixedPayloadStore,
  fingerprintExperimentPayload,
  type ExperimentDocument,
  type ExperimentExecutionHistoryDocument,
  type ExperimentHandlerServiceDocument,
  type ExperimentRequestState,
  type RequestDocument,
  type ServiceHandlerDocument,
} from "shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ExperimentCoordinator,
  type ExperimentCoordinatorCollections,
} from "./experiment-coordinator.js";

const taxonomy = { taxonomyRevisionId: "revision-taxonomy", ref: "catalog@r1", contentSha256: "a".repeat(64) };
const now = new Date("2026-01-01T00:00:00.000Z");
const atif: ServiceHandlerDocument = parseYaml(readFileSync(
  new URL("../../workers/post-processor/handler.yaml", import.meta.url), "utf8",
));
const consumer: ServiceHandlerDocument = {
  _id: "experiment-processing", type: "experiment-handler", version: 2,
  queue: "queue-experiment-processing", selector: "experiment-processing", autoBackfill: false,
  dependsOn: ["pp-atif"], dependencyMode: "all-runs",
};

function experiment(
  requests: ExperimentRequestState[],
  overrides: Partial<ExperimentDocument["execution"]> = {},
): ExperimentDocument {
  const fingerprint = fingerprintExperimentPayload(requests);
  return {
    _id: "experiment-1",
    experimentId: "experiment-1",
    projectId: "project-1",
    metadata: { name: "Experiment" },
    storageProfileVersion: EXPERIMENT_STORAGE_PROFILE_VERSION,
    stateVersion: 1,
    revision: {
      experimentRevisionId: "revision-1",
      revisionNumber: 1,
      memberCount: requests.length,
      membershipFingerprint: fingerprint,
      definitionFingerprint: "definition-1",
      createdAt: now,
    },
    execution: {
      experimentExecutionId: "execution-1",
      attemptNumber: 1,
      version: 1,
      requests: {
        storage: "inline",
        entryCount: requests.length,
        payloadFingerprint: fingerprint,
        payloadVersion: 1,
        entries: requests,
      },
      vectorFingerprint: fingerprint,
      handlerSummary: {},
      blocking: [],
      createdAt: now,
      updatedAt: now,
      ...overrides,
    },
    createdAt: now,
    updatedAt: now,
    finalizedAt: now,
  };
}

function cursor<T extends Document>(documents: T[]) {
  return {
    sort: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    toArray: vi.fn().mockResolvedValue(documents),
  };
}

function collections(input: {
  requests: RequestDocument[];
  services: ServiceHandlerDocument[];
  updatedExperiments?: ExperimentDocument[];
  currentExperiment?: ExperimentDocument;
}): ExperimentCoordinatorCollections {
  const updates = [...(input.updatedExperiments ?? [])];
  return {
    creationIntents: {
      find: vi.fn().mockReturnValue(cursor([{
        _id: "legacy", projectId: "project-1", experimentId: "experiment-1", repairAfter: now,
      }])),
      updateOne: vi.fn().mockResolvedValue({ modifiedCount: 1 }),
      deleteOne: vi.fn(),
    } as unknown as ExperimentCoordinatorCollections["creationIntents"],
    requests: {
      find: vi.fn().mockReturnValue(cursor(input.requests)),
      updateMany: vi.fn().mockResolvedValue({ matchedCount: 1 }),
    } as unknown as Collection<RequestDocument>,
    experiments: {
      findOne: vi.fn().mockResolvedValue(input.currentExperiment ?? null),
      findOneAndUpdate: vi.fn().mockImplementation(async () => updates.shift() ?? null),
    } as unknown as Collection<ExperimentDocument>,
    executions: {} as Collection<ExperimentExecutionHistoryDocument>,
    chunks: {} as Collection,
    services: {
      find: vi.fn().mockReturnValue(cursor(input.services)),
    } as unknown as Collection<ServiceHandlerDocument>,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ExperimentCoordinator", () => {
  it("queues ready Experiment reports independently from unused linked templates and Taxonome failures", async () => {
    const requestState: ExperimentRequestState = {
      requestId: "request-1",
      runId: "run-1",
      dependencies: [],
      blockers: [],
    };
    const initial = experiment([requestState], {
      taxonomy,
      handlerSummary: {
        "pp-readout": {
          status: "done",
          version: 1,
          updatedAt: now,
        },
      },
      reportTemplates: {},
      report: {
        reportId: "readout-1",
        url: "/api/v1/reports/readout-1",
        updatedAt: now,
      },
    });
    initial.revision.reportTemplateIds = [];
    const always = {
      _id: "always",
      projectId: "project-1",
      id: "always",
      subject: "experiment",
      name: "Always",
      userPrompt: "Summarize",
      trigger: { type: "always" as const },
      enabled: true,
      currentVersionId: "always:v1",
      currentVersion: 1,
      contentFingerprint: "always-fingerprint",
      createdAt: now,
    };
    const linked = {
      ...always,
      _id: "linked",
      id: "linked",
      name: "Linked",
      trigger: {
        type: "run-report-templates" as const,
        reportTemplateIds: ["security"],
      },
      currentVersionId: "linked:v1",
      contentFingerprint: "linked-fingerprint",
    };
    const insertOne = vi.fn().mockResolvedValue({ acknowledged: true });
    const enqueue = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(
      ExperimentStore.prototype,
      "updateReportTemplateSummaries",
    ).mockImplementation(async (input) => {
      const next = structuredClone(initial);
      next.execution.version = 2;
      next.execution.reportTemplates = input.summaries;
      return next;
    });
    const coordinator = new ExperimentCoordinator(
      {
        requests: {} as Collection<RequestDocument>,
        experiments: {} as Collection<ExperimentDocument>,
        executions: {} as Collection<ExperimentExecutionHistoryDocument>,
        chunks: {} as Collection,
        services: {
          find: vi.fn().mockReturnValue(
            cursor([
              {
                _id: "pp-readout",
                type: "experiment-handler",
                version: 1,
                queue: "queue-readout",
                selector: "readout",
                autoBackfill: false,
                dependsOn: [],
                dependencyMode: "all-runs",
              },
            ]),
          ),
        } as unknown as Collection<ServiceHandlerDocument>,
        reportTemplates: {
          find: vi.fn().mockReturnValue(cursor([always, linked])),
        } as unknown as Collection,
        reportTemplateVersions: {} as Collection,
        reports: {
          insertOne,
          findOne: vi.fn(),
        } as unknown as Collection,
      },
      enqueue,
    );
    const request = {
      _id: "request-1",
      projectId: "project-1",
      scenario: { task: "task", criteria: [] },
      workerType: "worker",
      createdAt: now,
      taskPromptId: "prompt",
      priority: 0,
      run: {
        _id: "run-1",
        attemptNumber: 1,
        status: "done",
        logsUrl: "https://logs",
        reportTemplateIds: [],
        handlerStatus: { "pp-taxonomy": { status: "failed", error: "taxonomy runtime failed", updatedAt: now } },
      },
    } as RequestDocument;

    const dispatched = await (
      coordinator as unknown as {
        dispatchReadyReportTemplates(
          experiment: ExperimentDocument,
          requests: readonly ExperimentRequestState[],
          requestById: ReadonlyMap<string, RequestDocument>,
          services: readonly ExperimentHandlerServiceDocument[],
        ): Promise<boolean>;
      }
    ).dispatchReadyReportTemplates(
      initial,
      [requestState],
      new Map([[request._id, request]]),
      [{ _id: "pp-readout", type: "experiment-handler", version: 1, queue: "queue-readout",
        selector: "readout", autoBackfill: false, dependsOn: [], dependencyMode: "all-runs" }],
    );

    expect(dispatched).toBe(true);
    expect(insertOne).toHaveBeenCalledTimes(1);
    expect(insertOne).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: expect.stringMatching(/^experiment-report-/),
        templateId: "always",
        templateVersionId: "always:v1",
        reportVersion: 1,
      }),
    );
    expect(
      vi.mocked(ExperimentStore.prototype.updateReportTemplateSummaries).mock
        .calls[0]?.[0].summaries,
    ).toMatchObject({
      always: { status: "queued", blockers: [] },
      linked: {
        status: "not-applicable",
        blockers: [
          {
            runTemplateId: "security",
            reason: "run-template-unused",
          },
        ],
      },
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ _id: "pp-readout" }),
      expect.objectContaining({
        type: "experiment-report",
        templateId: "always",
        templateVersionId: "always:v1",
      }),
    );
  });

  it("soft-deletes an uncommitted report when lifecycle deletion wins the CAS", async () => {
    const initial = experiment([], {
      handlerSummary: {
        "pp-readout": {
          status: "done",
          version: 1,
          updatedAt: now,
        },
      },
      reportTemplates: {},
      report: {
        reportId: "readout-1",
        url: "/api/v1/reports/readout-1",
        updatedAt: now,
      },
    });
    initial.revision.reportTemplateIds = [];
    const deleting = structuredClone(initial);
    deleting.lifecycle = {
      operationId: "operation-1",
      phase: "deleting",
      stateVersion: 1,
      targets: {
        storage: "inline",
        entryCount: 0,
        payloadFingerprint: fingerprintExperimentPayload([]),
        payloadVersion: 1,
        entries: [],
      },
      targetFingerprint: fingerprintExperimentPayload([]),
      progress: {
        expectedRequests: 0,
        completedRequests: 0,
        expectedReports: 0,
        completedReports: 0,
      },
      blocking: [],
      deleteRequestedAt: now,
    };
    const template = {
      _id: "always",
      projectId: "project-1",
      id: "always",
      subject: "experiment",
      name: "Always",
      userPrompt: "Summarize",
      trigger: { type: "always" as const },
      enabled: true,
      currentVersionId: "always:v1",
      currentVersion: 1,
      contentFingerprint: "always-fingerprint",
      createdAt: now,
    };
    const updateMany = vi.fn().mockResolvedValue({ modifiedCount: 1 });
    vi.spyOn(
      ExperimentStore.prototype,
      "updateReportTemplateSummaries",
    ).mockResolvedValue(null);
    vi.spyOn(
      ExperimentStore.prototype,
      "getIncludingDeleted",
    ).mockResolvedValue(deleting);
    const coordinator = new ExperimentCoordinator(
      {
        requests: {} as Collection<RequestDocument>,
        experiments: {} as Collection<ExperimentDocument>,
        executions: {} as Collection<ExperimentExecutionHistoryDocument>,
        chunks: {} as Collection,
        services: {
          find: vi.fn().mockReturnValue(cursor([{
            _id: "pp-readout",
            type: "experiment-handler",
            version: 1,
            queue: "queue-readout",
            selector: "readout",
            autoBackfill: false,
            dependsOn: [],
            dependencyMode: "all-runs",
          }])),
        } as unknown as Collection<ServiceHandlerDocument>,
        reportTemplates: {
          find: vi.fn().mockReturnValue(cursor([template])),
        } as unknown as Collection,
        reportTemplateVersions: {} as Collection,
        reports: {
          insertOne: vi.fn().mockResolvedValue({ acknowledged: true }),
          findOne: vi.fn(),
          updateMany,
        } as unknown as Collection,
      },
      vi.fn(),
    );

    const dispatched = await (
      coordinator as unknown as {
        dispatchReadyReportTemplates(
          experiment: ExperimentDocument,
          requests: readonly ExperimentRequestState[],
          requestById: ReadonlyMap<string, RequestDocument>,
          services: readonly ExperimentHandlerServiceDocument[],
        ): Promise<boolean>;
      }
    ).dispatchReadyReportTemplates(initial, [], new Map(), [{
      _id: "pp-readout", type: "experiment-handler", version: 1, queue: "queue-readout",
      selector: "readout", autoBackfill: false, dependsOn: [], dependencyMode: "all-runs",
    }]);

    expect(dispatched).toBe(false);
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-1",
        experimentId: "experiment-1",
        experimentExecutionId: "execution-1",
        status: "pending",
        deletedAt: { $exists: false },
      }),
      {
        $set: {
          deletedAt: expect.any(Date),
        },
      },
    );
  });

  it("keeps a soft-deleted member on the same blocked execution across polls", async () => {
    const member = { requestId: "request-1", runId: "run-1", dependencies: [], blockers: [] };
    const blocker = { requestId: member.requestId, runId: member.runId, handlerId: "request", reason: "request-missing" } as const;
    const missing = { ...member, blockers: [blocker] };
    const initial = experiment([member]);
    const blocked = experiment([missing], { version: 3, blocking: [blocker] });
    const db = collections({ requests: [], services: [], updatedExperiments: [blocked] });
    const coordinator = new ExperimentCoordinator(db);
    vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValueOnce(initial).mockResolvedValue(blocked);
    const update = vi.spyOn(ExperimentStore.prototype, "casUpdateRequestStates").mockResolvedValue({
      status: "applied", experiment: experiment([missing], { version: 2 }), requests: [missing],
    });
    const roll = vi.spyOn(ExperimentStore.prototype, "rollover");

    // The active-member query must exclude the soft-deleted row; the second pass
    // sees the published blocker and must not write it or create history again.
    for (let i = 0; i < 2; i++) {
      expect(await coordinator.reconcile(initial.projectId, initial.experimentId)).toMatchObject({
        readiness: "blocked", rolled: false, experiment: { execution: { attemptNumber: 1 } },
      });
    }
    expect(db.requests.find).toHaveBeenCalledWith(expect.objectContaining({ deletedAt: { $exists: false } }));
    expect(update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requests: [missing] }));
    expect(roll).not.toHaveBeenCalled();
  });

  it("projects authoritative run status and dispatches an exact execution message", async () => {
    const initialRequest: ExperimentRequestState = {
      requestId: "request-1",
      runId: "run-1",
      dependencies: [],
      blockers: [],
    };
    const projectedRequest: ExperimentRequestState = {
      ...initialRequest,
      dependencies: [
        {
          handlerId: "pp-atif",
          state: "ready",
          version: 3,
          updatedAt: now,
        },
      ],
    };
    const initial = experiment([initialRequest]);
    const projected = experiment([projectedRequest], { version: 2 });
    const queued = experiment([projectedRequest], {
      version: 3,
      handlerSummary: {
        "experiment-processing": {
          status: "queued",
          version: 2,
          claimToken: "claim-1",
          updatedAt: now,
        },
      },
    });

    vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValue(initial);
    vi.spyOn(FixedPayloadStore.prototype, "readRequests").mockResolvedValue([
      initialRequest,
    ]);
    vi.spyOn(
      ExperimentStore.prototype,
      "casUpdateRequestStates",
    ).mockResolvedValue({
      status: "applied",
      experiment: projected,
      requests: [projectedRequest],
    });
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const coordinator = new ExperimentCoordinator(
      collections({
        requests: [
          {
            _id: "request-1",
            projectId: "project-1",
            scenario: { task: "task", criteria: [] },
            workerType: "worker",
            createdAt: now,
            taskPromptId: "prompt-1",
            priority: 0,
            run: {
              _id: "run-1",
              attemptNumber: 1,
              status: "done",
              outcome: "failed",
              logsUrl: "https://logs",
              handlerStatus: {
                "pp-atif": {
                  status: "done",
                  version: 3,
                  updatedAt: now,
                },
                "unrelated-handler": {
                  status: "failed",
                  version: 1,
                  updatedAt: now,
                  error: "Unrelated failure",
                },
              },
            },
          },
        ],
        services: [atif, consumer],
        updatedExperiments: [queued],
      }),
      enqueue,
    );

    const result = await coordinator.reconcile("project-1", "experiment-1");

    expect(result?.dispatched).toBe(true);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ _id: "experiment-processing" }),
      {
        type: "experiment-processing",
        projectId: "project-1",
        experimentId: "experiment-1",
        experimentExecutionId: "execution-1",
        handlerId: "experiment-processing",
        handlerVersion: 2,
        claimToken: expect.any(String),
        executionVersion: 3,
      },
    );
  });

  it.each([false, true])("dispatches the generic readout after ATIF even if Taxonome failed (pinned=%s)", async (pinned) => {
    const initialRequest: ExperimentRequestState = {
      requestId: "request-1",
      runId: "run-1",
      dependencies: [],
      blockers: [],
    };
    const projectedRequest: ExperimentRequestState = {
      ...initialRequest,
      dependencies: [
        {
          handlerId: "pp-atif",
          state: "ready",
          version: 3,
          updatedAt: now,
        },
      ],
    };
    const initial = experiment([initialRequest], pinned ? { taxonomy } : {});
    const projected = experiment([projectedRequest], { version: 2 });
    const queued = experiment([projectedRequest], {
      version: 3,
      handlerSummary: {
        "pp-readout": {
          status: "queued",
          version: 2,
          claimToken: "claim-1",
          updatedAt: now,
        },
      },
    });

    vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValue(initial);
    vi.spyOn(FixedPayloadStore.prototype, "readRequests").mockResolvedValue([
      initialRequest,
    ]);
    vi.spyOn(
      ExperimentStore.prototype,
      "casUpdateRequestStates",
    ).mockResolvedValue({
      status: "applied",
      experiment: projected,
      requests: [projectedRequest],
    });
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const coordinator = new ExperimentCoordinator(
      collections({
        requests: [
          {
            _id: "request-1",
            projectId: "project-1",
            scenario: { task: "task", criteria: [] },
            workerType: "worker",
            createdAt: now,
            taskPromptId: "prompt-1",
            priority: 0,
            run: {
              _id: "run-1",
              attemptNumber: 1,
              status: "done",
              outcome: "failed",
              logsUrl: "https://logs",
              handlerStatus: {
                "pp-atif": {
                  status: "done",
                  version: 3,
                  updatedAt: now,
                },
                ...(pinned ? { "pp-taxonomy": { status: "failed" as const, version: 3, updatedAt: now } } : {}),
                "unrelated-handler": {
                  status: "failed",
                  version: 1,
                  updatedAt: now,
                  error: "Unrelated failure",
                },
              },
            },
          },
        ],
        services: [
          // A stale registration must not add another prerequisite to this vector.
          {
            _id: "pp-observations",
            type: "post-process-handler",
            version: 1,
            queue: "post-processor-queue",
            selector: "observations",
            autoBackfill: false,
            dependsOn: [],
          },
          {
            _id: "pp-atif",
            type: "post-process-handler",
            version: 3,
            queue: "post-processor-queue",
            selector: "atif",
            autoBackfill: true,
            dependsOn: [],
          },
          {
            _id: "pp-taxonomy",
            type: "post-process-handler",
            version: 3,
            queue: "post-processor-queue",
            selector: "taxonomy",
            autoBackfill: true,
            dependsOn: ["pp-atif"],
          },
          {
            _id: "pp-readout",
            type: "experiment-handler",
            version: 2,
            queue: "pp-readout-queue",
            selector: "readout",
            autoBackfill: false,
            dependsOn: ["pp-atif"],
            dependencyMode: "all-runs",
          },
        ],
        updatedExperiments: [queued],
      }),
      enqueue,
    );

    const result = await coordinator.reconcile("project-1", "experiment-1");

    expect(result?.dispatched).toBe(true);
    expect(ExperimentStore.prototype.casUpdateRequestStates).toHaveBeenCalledWith(
      expect.objectContaining({ requests: [projectedRequest] }),
    );
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ _id: "pp-readout" }),
      {
        type: "readout",
        projectId: "project-1",
        experimentId: "experiment-1",
        experimentExecutionId: "execution-1",
        handlerId: "pp-readout",
        handlerVersion: 2,
        claimToken: expect.any(String),
        executionVersion: 3,
      },
    );
  });

  it("bounds aggregate execution blockers while retaining exact request projections", async () => {
    const requests: ExperimentRequestState[] = Array.from(
      { length: 40 },
      (_, index) => ({
        requestId: `request-${index}`,
        runId: `run-${index}`,
        dependencies: [],
        blockers: [],
      }),
    );
    const projectedRequests: ExperimentRequestState[] = requests.map(
      (request) => ({
        ...request,
        dependencies: [
          {
            handlerId: "pp-atif",
            state: "waiting",
          },
        ],
        blockers: [
          {
            requestId: request.requestId,
            runId: request.runId,
            handlerId: "pp-atif",
            reason: "dependency-not-ready",
          },
        ],
      }),
    );
    const initial = experiment(requests);
    const projected = experiment(projectedRequests, { version: 2 });
    const bounded = experiment(projectedRequests, {
      version: 3,
      blocking: projectedRequests
        .flatMap((request) => request.blockers)
        .slice(0, 32),
    });
    vi.spyOn(ExperimentStore.prototype, "get")
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(bounded);
    vi.spyOn(FixedPayloadStore.prototype, "readRequests").mockResolvedValue(
      requests,
    );
    vi.spyOn(
      ExperimentStore.prototype,
      "casUpdateRequestStates",
    ).mockResolvedValue({
      status: "applied",
      experiment: projected,
      requests: projectedRequests,
    });
    const coordinatorCollections = collections({
      requests: requests.map((request) => ({
        _id: request.requestId,
        projectId: "project-1",
        scenario: { task: "task", criteria: [] },
        workerType: "worker",
        createdAt: now,
        taskPromptId: "prompt-1",
        priority: 0,
        run: {
          _id: request.runId,
          attemptNumber: 1,
          status: "done",
          logsUrl: "https://logs",
          handlerStatus: {},
        },
      })),
      services: [atif, consumer],
      updatedExperiments: [bounded],
    });
    const coordinator = new ExperimentCoordinator(coordinatorCollections);

    const result = await coordinator.reconcile("project-1", "experiment-1");

    expect(result?.experiment.execution.blocking).toHaveLength(32);
    expect(
      vi.mocked(coordinatorCollections.experiments.findOneAndUpdate).mock
        .calls[0]?.[1],
    ).toMatchObject({
      $set: {
        "execution.blocking": bounded.execution.blocking,
      },
    });
    expect(
      vi.mocked(ExperimentStore.prototype.casUpdateRequestStates).mock
        .calls[0]?.[0].requests,
    ).toHaveLength(40);
  });

  it.each([
    {
      name: "trajectory generation failed",
      services: [
        {
          _id: "pp-atif",
          type: "post-process-handler" as const,
          version: 1,
          queue: "post-processor-queue",
          selector: "atif",
          autoBackfill: false,
          dependsOn: [],
        },
      ],
      handlerStatus: {
        "pp-atif": {
          status: "failed" as const,
          version: 1,
          updatedAt: now,
          error: "Trajectory generation failed",
        },
      },
      expectedState: "failed",
      expectedReason: "dependency-failed",
    },
    {
      name: "a trajectory prerequisite failed",
      services: [
        {
          _id: "trajectory-prerequisite",
          type: "post-process-handler" as const,
          version: 1,
          queue: "queue-trajectory-prerequisite",
          selector: "trajectory-prerequisite",
          autoBackfill: false,
          dependsOn: [],
        },
        {
          _id: "pp-atif",
          type: "post-process-handler" as const,
          version: 1,
          queue: "post-processor-queue",
          selector: "atif",
          autoBackfill: false,
          dependsOn: ["trajectory-prerequisite"],
        },
      ],
      handlerStatus: {
        "trajectory-prerequisite": {
          status: "failed" as const,
          version: 1,
          updatedAt: now,
          error: "Prerequisite failed",
        },
      },
      expectedState: "blocked",
      expectedReason: "dependency-blocked",
    },
  ])("does not dispatch when $name", async ({
    services,
    handlerStatus,
    expectedState,
    expectedReason,
  }) => {
    const initialRequest: ExperimentRequestState = {
      requestId: "request-1",
      runId: "run-1",
      dependencies: [],
      blockers: [],
    };
    const projectedRequest: ExperimentRequestState = {
      ...initialRequest,
      dependencies: [{
        handlerId: "pp-atif",
        state: expectedState as "failed" | "blocked",
      }],
      blockers: [{
        requestId: "request-1",
        runId: "run-1",
        handlerId: "pp-atif",
        reason: expectedReason as "dependency-failed" | "dependency-blocked",
        ...(expectedReason === "dependency-failed"
          ? { error: "Trajectory generation failed" }
          : {}),
      }],
    };
    const initial = experiment([initialRequest]);
    const projected = experiment([projectedRequest], {
      version: 2,
      blocking: projectedRequest.blockers,
    });
    vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValue(initial);
    vi.spyOn(FixedPayloadStore.prototype, "readRequests").mockResolvedValue([
      initialRequest,
    ]);
    vi.spyOn(
      ExperimentStore.prototype,
      "casUpdateRequestStates",
    ).mockImplementation(async ({ requests }) => {
      // An absent or unrelated dependency could also prevent dispatch. Check
      // that the coordinator identified the real blocker before persisting it.
      expect(requests[0].blockers).toEqual(projectedRequest.blockers);
      return { status: "applied", experiment: projected, requests };
    });
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const coordinator = new ExperimentCoordinator(
      collections({
        requests: [{
          _id: "request-1",
          projectId: "project-1",
          scenario: { task: "task", criteria: [] },
          workerType: "worker",
          createdAt: now,
          taskPromptId: "prompt-1",
          priority: 0,
          run: {
            _id: "run-1",
            attemptNumber: 1,
            status: "done",
            logsUrl: "https://logs",
            handlerStatus,
          },
        }],
        services: [
          ...services,
          {
            _id: "pp-readout",
            type: "experiment-handler",
            version: 1,
            queue: "queue-pp-readout",
            selector: "readout",
            autoBackfill: false,
            dependsOn: ["pp-atif"],
            dependencyMode: "all-runs",
          },
        ],
      }),
      enqueue,
    );

    const result = await coordinator.reconcile("project-1", "experiment-1");

    expect(result?.dispatched).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("re-enqueues a dropped notice without changing its exact identity", async () => {
    const requestState: ExperimentRequestState = {
      requestId: "request-1",
      runId: "run-1",
      dependencies: [
        {
          handlerId: "pp-atif",
          state: "ready",
          updatedAt: now,
        },
      ],
      blockers: [],
    };
    const queuedAt = new Date(Date.now() - 60_000);
    const current = experiment([requestState], {
      version: 7,
      handlerSummary: {
        "experiment-processing": {
          status: "queued",
          version: 2,
          claimToken: "claim-original",
          updatedAt: queuedAt,
        },
      },
    });

    vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValue(current);
    vi.spyOn(FixedPayloadStore.prototype, "readRequests").mockResolvedValue([
      requestState,
    ]);
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const coordinator = new ExperimentCoordinator(
      collections({
        requests: [
          {
            _id: "request-1",
            projectId: "project-1",
            scenario: { task: "task", criteria: [] },
            workerType: "worker",
            createdAt: now,
            taskPromptId: "prompt-1",
            priority: 0,
            run: {
              _id: "run-1",
              attemptNumber: 1,
              status: "done",
              logsUrl: "https://logs",
              handlerStatus: {
                "pp-atif": {
                  status: "done",
                  updatedAt: now,
                },
              },
            },
          },
        ],
        services: [atif, consumer],
      }),
      enqueue,
    );

    const result = await coordinator.reconcile("project-1", "experiment-1");

    expect(result?.dispatched).toBe(true);
    expect(enqueue).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        experimentExecutionId: "execution-1",
        executionVersion: 7,
        claimToken: "claim-original",
      }),
    );
  });

  it("re-enqueues a crashed readout only after rotating its expired generation durably", async () => {
    const member: ExperimentRequestState = {
      requestId: "request-1", runId: "run-1",
      dependencies: [{ handlerId: "pp-atif", state: "ready", updatedAt: now }],
      blockers: [],
    };
    const expired = experiment([member], {
      version: 7, handlerSummary: {
        "pp-readout": { status: "processing", claimToken: "old", version: 1, updatedAt: now, leaseExpiresAt: new Date(0) },
      },
    });
    vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValue(expired);
    vi.spyOn(FixedPayloadStore.prototype, "readRequests").mockResolvedValue([member]);
    const recover = vi.spyOn(ExperimentStore.prototype, "requeueExpiredHandler")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(experiment([member], { version: 8 }));
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const coordinator = new ExperimentCoordinator(collections({
      services: [atif, { ...consumer, _id: "pp-readout", selector: "readout", version: 1 }],
      requests: [{
        _id: member.requestId, projectId: expired.projectId, scenario: { task: "task", criteria: [] },
        workerType: "worker", priority: 0, createdAt: now,
        run: { _id: member.runId, attemptNumber: 1, status: "done", handlerStatus: { "pp-atif": { status: "done", updatedAt: now } } },
      }],
    }), enqueue);
    // The failed CAS represents another worker's last-moment renewal.
    await coordinator.reconcile(expired.projectId, expired.experimentId);
    expect(enqueue).not.toHaveBeenCalled();
    await coordinator.reconcile(expired.projectId, expired.experimentId);
    const replacement = recover.mock.calls[1][0].nextClaimToken;
    expect(replacement).not.toBe("old");
    expect(enqueue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      claimToken: replacement, handlerId: "pp-readout", executionVersion: 8,
    }));
  });

  it("finalizes an interrupted pending creation before marking its requests", async () => {
    const requestState: ExperimentRequestState = {
      requestId: "request-1",
      runId: "run-1",
      dependencies: [],
      blockers: [],
    };
    const pending = experiment([requestState]);
    pending.revision.membershipFingerprint = pending.execution.vectorFingerprint =
      fingerprintExperimentPayload([{ requestId: requestState.requestId, runId: requestState.runId }]);
    delete pending.finalizedAt;
    const finalized = { ...pending, finalizedAt: now };
    const experimentCollections = collections({
      requests: [
        {
          _id: "request-1",
          projectId: "project-1",
          scenario: { task: "task", criteria: [] },
          workerType: "worker",
          createdAt: now,
          taskPromptId: "prompt-1",
          priority: 0,
          experimentId: "experiment-1",
          experimentExpectedRequestCount: 1,
          experimentRequestIndex: 0,
          experimentInitialRunId: "run-1",
          run: {
            _id: "run-1",
            attemptNumber: 1,
            status: "pending",
            logsUrl: "https://logs",
          },
        },
      ],
      services: [],
      currentExperiment: pending,
    });
    const finalize = vi
      .spyOn(ExperimentStore.prototype, "finalizeCreation")
      .mockResolvedValue(finalized);
    const coordinator = new ExperimentCoordinator(experimentCollections);

    const recovered = await coordinator.recoverInterruptedCreations();

    expect(recovered).toBe(1);
    expect(finalize).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-1",
        experimentId: "experiment-1",
        expectedExperimentExecutionId: "execution-1",
        expectedStateVersion: 1,
      }),
    );
    expect(experimentCollections.requests.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-1",
        experimentId: "experiment-1",
      }),
      { $set: { experimentFinalizedAt: expect.any(Date) } },
    );
  });
});
