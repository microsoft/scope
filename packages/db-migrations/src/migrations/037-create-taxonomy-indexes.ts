// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Db } from "mongodb";
import type { MigrationInterface } from "mongo-migrate-ts";
import { ensureTaxonomyIndexes } from "../taxonomy-indexes.js";

export class CreateTaxonomyIndexes implements MigrationInterface {
  async up(db: Db): Promise<void> {
    await ensureTaxonomyIndexes(db);
  }

  async down(): Promise<void> {
    console.log("[037-down] Retaining taxonomy indexes and immutable revisions");
  }
}
