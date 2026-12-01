// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { DequeuedMessageItem } from "@azure/storage-queue";
import type { Db } from "mongodb";
import type { RequestDocument } from "shared";
import { vi } from "vitest";
import { PostProcessor } from "../../workers/post-processor/src/post-processor.js";

/** Drive the real dequeue path with disposable collections and injected queue receipts. */
export class TestWorker extends PostProcessor {
  readonly ack = vi.fn();
  readonly defer = vi.fn();

  constructor(db: Db) {
    super({ mongoUri: "mongodb://localhost", mongoDatabase: "unused", mongoCollection: "requests",
      storageAccountName: "devstoreaccount1", storageConnectionString: "UseDevelopmentStorage=true",
      queueName: "post-processor-queue", batchSize: 1, pollIntervalMs: 1000, redisHost: "localhost",
      redisPort: 6379, redisPassword: "" });
    this.db = db;
    this.collection = db.collection<RequestDocument>("requests");
  }

  protected override safeDeleteMessage = async () => { this.ack(); };
  protected override safeDeferMessage = async () => { this.defer(); };

  async deliver(payload: Record<string, unknown>) {
    const doc = await this.collection.findOne({ _id: String(payload.requestId) });
    if (!doc) throw new Error("Missing test request");
    await this.handleRequest(doc, { messageId: "delivery" } as DequeuedMessageItem,
      { popReceipt: "receipt", stop: () => "receipt" }, async () => {}, payload);
  }
}
