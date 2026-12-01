// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Db } from "mongodb";
import { expect, it, vi } from "vitest";
import { ExperimentCreationRepair } from "./migrations/039-experiment-creation-repair.js";

it.each(["experiment-creation-intents.repairAfter", "requests.experimentId", "experiment-executions.attemptNumber",
  "experiment-chunks.ownerId", "experiment-chunks.entries.position"])(
  "stops before backfill when Cosmos silently omits %s", async (missing) => {
    // createIndex can report success on Cosmos even if the corresponding key is missing.
    const db = { collection: (collection: string) => {
      let actual: Record<string, number>[] = [];
      return {
        createIndex: vi.fn(async (key: Record<string, number>) => {
          if (`${collection}.${Object.keys(key)[0]}` !== missing) actual = [key];
          return "reported-success";
        }),
        listIndexes: () => ({ toArray: async () => actual.map((key) => ({ key })) }),
      };
    } } as unknown as Db;
    await expect(new ExperimentCreationRepair().up(db)).rejects.toThrow(`Missing required index ${missing}:`);
  },
);
