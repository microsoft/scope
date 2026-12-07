// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Db } from "mongodb";
import type { MigrationInterface } from "mongo-migrate-ts";
import { ensureTaxonomyIndexes } from "../taxonomy-indexes.js";

/** Recheck deployments where the original 037 recorded success despite missing indexes. */
export class VerifyTaxonomyIndexes implements MigrationInterface {
  async up(db: Db): Promise<void> {
    await ensureTaxonomyIndexes(db);
  }

  async down(): Promise<void> {
    console.log("[044-down] Retaining verified taxonomy indexes");
  }
}
