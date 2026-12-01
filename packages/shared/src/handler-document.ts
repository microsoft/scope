// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFileSync } from "node:fs";
import { parse } from "yaml";
import type { HandlerServiceDocument } from "./types/types.js";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Validate registration metadata before it can become a dispatch or runtime contract. */
export function parseHandlerDocument(raw: unknown): HandlerServiceDocument {
  if (!raw || typeof raw !== "object") throw new Error("handler.yaml must contain a mapping");
  const { _id, type, version, queue, selector, autoBackfill, dependsOn = [] } = raw as Record<string, unknown>;
  if (!isNonEmptyString(_id)) throw new Error("handler.yaml: '_id' is required");
  if (type !== "post-process-handler") throw new Error("handler.yaml: 'type' must be 'post-process-handler'");
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new Error("handler.yaml: 'version' must be a positive safe integer");
  }
  if (!isNonEmptyString(queue)) throw new Error("handler.yaml: 'queue' is required");
  if (!isNonEmptyString(selector) || _id !== `pp-${selector}`) {
    throw new Error("handler.yaml: '_id' must equal pp- plus the handler selector");
  }
  if (typeof autoBackfill !== "boolean") throw new Error("handler.yaml: 'autoBackfill' must be a boolean");
  if (!Array.isArray(dependsOn) || !dependsOn.every(isNonEmptyString)) {
    throw new Error("handler.yaml: 'dependsOn' must be an array of handler IDs");
  }
  return { _id, type, version, queue, selector, autoBackfill, dependsOn };
}

/** Read the packaged metadata once at worker or registration-job startup. */
export function readHandlerDocument(path: string | URL): HandlerServiceDocument {
  return parseHandlerDocument(parse(readFileSync(path, "utf8")));
}
