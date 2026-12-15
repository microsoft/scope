// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Db, IndexSpecification } from "mongodb";
import type { MigrationInterface } from "mongo-migrate-ts";

const ROUTING_INDEXES: Array<{
  key: IndexSpecification;
  name: string;
}> = [
  {
    key: { "modelRouting.engine": 1 },
    name: "modelRouting.engine_1",
  },
  {
    key: { "modelRouting.tier": 1 },
    name: "modelRouting.tier_1",
  },
];

/**
 * Add focused single-field indexes for project-scoped requested-routing filters.
 *
 * Cosmos intersects these equality indexes with the existing projectId index;
 * compound indexes would add write RU without improving the cached facet groups.
 */
export class AddRoutingFilterIndexes implements MigrationInterface {
  async up(db: Db): Promise<void> {
    const requests = db.collection("requests");
    for (const { key, name } of ROUTING_INDEXES) {
      try {
        await requests.createIndex(key, { name });
        console.log(`[045] Created ${name} on requests`);
      } catch (error) {
        console.log(
          `[045] ${name} already exists or could not be created: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    // Cosmos can acknowledge unsupported index requests without retaining them.
    const names = new Set(
      (await requests.listIndexes().toArray()).map((index) => index.name)
    );
    const missing = ROUTING_INDEXES.filter(({ name }) => !names.has(name));
    if (missing.length > 0) {
      throw new Error(
        `Routing filter indexes were not retained: ${missing
          .map(({ name }) => name)
          .join(", ")}`
      );
    }
  }

  async down(): Promise<void> {
    console.log(
      "[045-down] Retaining routing filter indexes; drop them manually if needed"
    );
  }
}
