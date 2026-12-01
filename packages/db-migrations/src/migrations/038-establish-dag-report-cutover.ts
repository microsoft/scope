// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Db } from "mongodb";
import type { MigrationInterface } from "mongo-migrate-ts";

/** Record the start of DAG-owned automatic reports without mutating run history. */
export class EstablishDagReportCutover implements MigrationInterface {
  async up(db: Db): Promise<void> {
    await db.collection<{ _id: string; finishedAtFrom: Date }>("services").updateOne(
      { _id: "dag-report-cutover" }, { $setOnInsert: { finishedAtFrom: new Date() } }, { upsert: true },
    );
  }

  async down(_db: Db): Promise<void> {
    // Keep the first epoch. Moving it on re-deploy would abandon pending intents.
  }
}
