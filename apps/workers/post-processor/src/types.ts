// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Collection, Db, Filter } from "mongodb";
import type { BlobStorage, DependencyClaims, LogEvent, RequestDocument } from "shared";

/** Queue message dispatched by the PostProcessorDispatcher in the scheduler. */
export interface PostProcessorMessage {
  type: string;        // "atif" | future handler types
  requestId: string;
  runId: string;
  /** Target from registration. Absent on legacy queue messages. */
  handlerVersion?: number;
  /** Downstream deliveries pin their parent generations and identify their own queued marker. */
  dependencyClaims?: DependencyClaims;
  dispatchId?: string;
  /** Exact pin permitting this optional producer delivery; absent on legacy messages. */
  taxonomyTarget?: NonNullable<RequestDocument["run"]>["taxonomyTarget"];
  iteration?: number;  // If omitted, process all iterations in the run
}

/** Context passed to each handler's `process()` method. */
export interface HandlerContext {
  blobStorage: BlobStorage;
  collection: Collection<RequestDocument>;
  db?: Db;
  /** Namespace for immutable artifacts. A takeover must never overwrite another owner's output. */
  claimId: string;
  /** Include in every authoritative result write, not just a pre-write ownership check. */
  ownerFilter: Filter<RequestDocument>;
  log: (level: LogEvent["level"], msg: string, data?: Record<string, unknown>) => Promise<void>;
}

/** Interface for post-processing handlers (extensibility point). */
export interface PostProcessHandler {
  readonly type: string;
  readonly version: number;
  readonly autoBackfill: boolean;
  process(message: PostProcessorMessage, ctx: HandlerContext): Promise<void>;
}
