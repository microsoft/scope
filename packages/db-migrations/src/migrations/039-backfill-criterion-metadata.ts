// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Db } from "mongodb";
import type { MigrationInterface } from "mongo-migrate-ts";
import { batchUpdate } from "../batch-update.js";

/** Materialize the legacy gate default and each kind's missing subject without changing explicit choices. */
export class BackfillCriterionMetadata implements MigrationInterface {
  async up(db: Db): Promise<void> {
    const criteria = db.collection("criteria");
    // Mongo equality to null matches both absent fields and explicit nulls.
    await batchUpdate(criteria, { kind: null }, { $set: { kind: "gate" } }, "[039] legacy gates", true);
    for (const [kind, subject] of [["gate", "iteration"], ["observation", "run"]]) {
      await batchUpdate(criteria, { kind, subject: null }, { $set: { subject } }, `[039] ${kind} subjects`, true);
    }
  }

  async down(_db: Db): Promise<void> {
    // Older versions ignore these fields. Removing them could destroy an authored observation.
  }
}
