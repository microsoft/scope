// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFileSync } from "node:fs";
import { parse } from "yaml";
import type { ServiceHandlerDocument } from "./types/types.js";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Handler IDs are both MongoDB path segments and keys in ordinary JavaScript objects. */
export function isSafeHandlerId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value)
    && !Object.hasOwn(Object.prototype, value);
}

/** Azure Storage queue names: 3–63 lowercase letters/digits with single, interior dashes. */
function isAzureQueueName(value: unknown): value is string {
  return typeof value === "string" && value.length >= 3 && value.length <= 63
    && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

/** Validate registration metadata before it can become a dispatch or runtime contract. */
export function parseHandlerDocument(raw: unknown): ServiceHandlerDocument {
  if (!raw || typeof raw !== "object") throw new Error("handler.yaml must contain a mapping");
  const { _id, type, version, queue, selector, autoBackfill, dependsOn = [], dependencyMode } = raw as Record<string, unknown>;
  if (!isSafeHandlerId(_id)) throw new Error("handler.yaml: '_id' must be a safe handler ID");
  if (type !== "post-process-handler" && type !== "experiment-handler") {
    throw new Error("handler.yaml: unsupported handler 'type'");
  }
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new Error("handler.yaml: 'version' must be a positive safe integer");
  }
  if (!isAzureQueueName(queue)) throw new Error("handler.yaml: 'queue' must be an Azure Storage queue name");
  if (!isNonEmptyString(selector)) throw new Error("handler.yaml: 'selector' is required");
  if (type === "post-process-handler" && _id !== `pp-${selector}`) {
    throw new Error("handler.yaml: '_id' must equal pp- plus the handler selector");
  }
  if (typeof autoBackfill !== "boolean") throw new Error("handler.yaml: 'autoBackfill' must be a boolean");
  if (!Array.isArray(dependsOn) || !dependsOn.every(isSafeHandlerId)) {
    throw new Error("handler.yaml: 'dependsOn' must be an array of handler IDs");
  }
  const common = { _id, version, queue, selector, autoBackfill, dependsOn };
  if (type === "experiment-handler") {
    if (dependencyMode !== "all-runs") throw new Error("handler.yaml: experiment handlers require dependencyMode: 'all-runs'");
    return { ...common, type, dependencyMode };
  }
  return { ...common, type };
}

/** Read the packaged metadata once at worker or registration-job startup. */
export function readHandlerDocument(path: string | URL): ServiceHandlerDocument {
  return parseHandlerDocument(parse(readFileSync(path, "utf8")));
}
