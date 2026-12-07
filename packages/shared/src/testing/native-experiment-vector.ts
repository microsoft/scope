// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { assignExperimentRequestBucket, computeExperimentChunkId } from "../experiments/routing.js";
import {
  EXPERIMENT_REQUEST_BUCKET_ASSIGNMENT_VERSION as assignmentVersion,
  EXPERIMENT_STORAGE_PROFILE_VERSION as storageProfileVersion,
  type ExperimentDocument, type ExperimentRequestState,
} from "../experiments/types.js";

/** Disk-backed scale fixture: store actual hash-routed Mongo-shaped chunks, never a 250k-element test array. */
export function persistNativeVector(db: DatabaseSync) {
  const memberCount = 250_000;
  const bucketCount = 12_500;
  const identity = { projectId: "p", experimentId: "e", ownerId: "x", generation: 1 };
  const now = new Date("2026-01-01T00:00:00Z");
  function stateAt(position: number): ExperimentRequestState {
    return { requestId: `request-${position}`, runId: `run-${position}`, dependencies: [], blockers: [] };
  }
  db.exec(`
    PRAGMA cache_size = -1024;
    PRAGMA journal_mode = OFF;
    CREATE TABLE positions(bucket INTEGER, position INTEGER, PRIMARY KEY(bucket, position)) WITHOUT ROWID;
    CREATE TABLE documents(id TEXT PRIMARY KEY, json TEXT);
    BEGIN;
  `);
  const assign = db.prepare("INSERT INTO positions VALUES (?, ?)");
  const payloadHash = createHash("sha256").update("[");
  const vectorHash = createHash("sha256").update("[");
  for (let position = 0; position < memberCount; position++) {
    const state = stateAt(position);
    const { requestId, runId } = state;
    assign.run(assignExperimentRequestBucket(requestId, bucketCount), position);
    const delimiter = position === 0 ? "" : ",";
    payloadHash.update(delimiter).update(JSON.stringify(state));
    vectorHash.update(delimiter).update(JSON.stringify({ requestId, runId }));
  }
  const payloadFingerprint = payloadHash.update("]").digest("base64url");
  const vectorFingerprint = vectorHash.update("]").digest("base64url");
  const positions = db.prepare("SELECT position FROM positions WHERE bucket = ? ORDER BY position");
  const save = db.prepare("INSERT INTO documents VALUES (?, ?)");
  const chunkIds: string[] = [];
  for (let chunkIndex = 0; chunkIndex < bucketCount; chunkIndex++) {
    const _id = computeExperimentChunkId({ ...identity, kind: "requests", chunkIndex });
    const entries = Array.from(positions.iterate(chunkIndex), row => {
      const position = row.position as number;
      return { position, state: stateAt(position) };
    });
    save.run(_id, JSON.stringify({
      _id, ...identity, kind: "requests", chunkIndex, bucketCount, storageProfileVersion,
      assignmentVersion, payloadFingerprint, version: 1, entries, createdAt: now, updatedAt: now,
    }));
    chunkIds.push(_id);
  }
  const root: ExperimentDocument = {
    _id: identity.experimentId, experimentId: identity.experimentId, projectId: identity.projectId,
    metadata: { name: "Native-size vector" }, stateVersion: 1, storageProfileVersion,
    revision: {
      experimentRevisionId: "r", revisionNumber: 1, memberCount, membershipFingerprint: "m",
      definitionFingerprint: "d", reportTemplateIds: [], createdAt: now,
    },
    execution: {
      experimentExecutionId: identity.ownerId, attemptNumber: 1, version: 1,
      requests: {
        storage: "chunked", entryCount: memberCount, payloadFingerprint, payloadVersion: 1,
        assignmentVersion, bucketCount, chunkIds,
      },
      vectorFingerprint, handlerSummary: {}, reportTemplates: {}, blocking: [], createdAt: now, updatedAt: now,
    },
    createdAt: now, updatedAt: now, finalizedAt: now,
  };
  save.run(root._id, JSON.stringify(root));
  db.exec("COMMIT");
  return { root, lastChunk: chunkIds.at(-1)!, memberCount, bucketCount };
}
