// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import {
  assignExperimentRequestBucket,
  computeExperimentChunkId,
  type ExperimentExecution,
} from "shared";
import { describe, expect, it, vi } from "vitest";
import type { RouteContext } from "../route-context.js";
import { readMemberPage } from "./experiment-members.js";

const projectId = "project";
const experimentId = "experiment";

function requestRows() {
  return [
    { _id: "request-1", modelRouting: { engine: "fusion", tier: "standard" } },
    { _id: "request-2", model: "fixed-model" },
    { _id: "request-3", modelRouting: { engine: "fusion", tier: "high" } },
    { _id: "request-4", modelRouting: { engine: "fusion", tier: "max" } },
  ];
}

function routeContext(chunkRows: unknown[] = []): RouteContext {
  const rows = requestRows();
  return {
    requestCollection: {
      find: vi.fn((filter: Record<string, unknown>) => {
        const ids = (filter._id as { $in: string[] }).$in;
        const engine = (
          filter["modelRouting.engine"] as { $in?: string[] } | undefined
        )?.$in;
        const tier = (
          filter["modelRouting.tier"] as { $in?: string[] } | undefined
        )?.$in;
        return {
          toArray: vi.fn().mockResolvedValue(
            rows.filter(
              (row) =>
                ids.includes(row._id) &&
                (!engine ||
                  (row.modelRouting &&
                    engine.includes(row.modelRouting.engine))) &&
                (!tier ||
                  (row.modelRouting && tier.includes(row.modelRouting.tier)))
            )
          ),
        };
      }),
      aggregate: vi.fn((pipeline: Array<Record<string, unknown>>) => {
        const ids = (
          (pipeline[0].$match as { _id: { $in: string[] } })._id.$in
        );
        return {
          toArray: vi.fn().mockResolvedValue(
            rows
              .filter((row) => ids.includes(row._id))
              .map((row, index) => ({
                ...row,
                workerType: "coder-acp-copilot",
                task: `Task ${index + 1}`,
                run: {
                  _id: `run-${row._id.at(-1)}`,
                  status: "done",
                },
              }))
          ),
        };
      }),
    },
    experimentChunksCollection: {
      aggregate: vi.fn().mockReturnValue({
        toArray: vi.fn().mockResolvedValue(chunkRows),
      }),
    },
    runsCollection: {
      find: vi.fn().mockReturnValue({
        toArray: vi.fn().mockResolvedValue([]),
      }),
    },
  } as unknown as RouteContext;
}

const inlineExecution = {
  experimentExecutionId: "execution",
  attemptNumber: 1,
  requests: {
    storage: "inline",
    entryCount: 4,
    entries: [
      { requestId: "request-1", runId: "run-1" },
      { requestId: "request-2", runId: "run-2" },
      { requestId: "request-3", runId: "run-3" },
      { requestId: "request-4", runId: "run-4" },
    ],
  },
} satisfies Pick<
  ExperimentExecution,
  "experimentExecutionId" | "attemptNumber" | "requests"
>;

describe("Experiment member routing filters", () => {
  it("filters the complete inline vector before pagination", async () => {
    const result = await readMemberPage(
      routeContext(),
      projectId,
      experimentId,
      inlineExecution,
      {
        requestOffset: 0,
        requestLimit: 1,
        routingEngine: "fusion",
        routingTier: ["high", "max"],
      },
      false
    );

    expect(result.matchingRequestCount).toBe(2);
    expect(result.requests.map((request) => request.requestId)).toEqual([
      "request-3",
    ]);
  });

  it("filters and paginates a validated chunked vector", async () => {
    const bucketCount = 2;
    const identity = {
      projectId,
      experimentId,
      ownerId: "execution",
      kind: "requests",
      generation: 1,
    };
    const chunkRows = inlineExecution.requests.entries.map((entry, position) => {
      const chunkIndex = assignExperimentRequestBucket(
        entry.requestId,
        bucketCount
      );
      return {
        _id: computeExperimentChunkId({ ...identity, chunkIndex }),
        chunkIndex,
        position,
        ...entry,
      };
    });
    const execution = {
      ...inlineExecution,
      requests: {
        storage: "chunked",
        entryCount: 4,
        bucketCount,
      },
    } satisfies Pick<
      ExperimentExecution,
      "experimentExecutionId" | "attemptNumber" | "requests"
    >;

    const result = await readMemberPage(
      routeContext(chunkRows),
      projectId,
      experimentId,
      execution,
      {
        requestOffset: 1,
        requestLimit: 1,
        routingEngine: "fusion",
        routingTier: ["high", "max"],
      }
    );

    expect(result.matchingRequestCount).toBe(2);
    expect(result.requests.map((request) => request.requestId)).toEqual([
      "request-4",
    ]);
  });
});
