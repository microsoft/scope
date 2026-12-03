// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

export * from "./ingest.js";
export * from "./ownership.js";
export * from "./policy.js";
export {
  SCOPE_ATIF_EXTENSION_VERSION,
  normalizeOwnedScopeExtensions,
  normalizeScopeExtensions,
  type ScopeAtif,
  type ScopeDiscovery,
  type ScopeInputValidationIssue,
  type ScopeSource,
} from "./scope-extensions.js";
export * from "./source-map.js";
export * from "./types.js";
export * from "./upcasters/v1.6-to-v1.7.js";
export * from "./upcasters/v1.7-to-v1.8.js";
export * from "./validators/v1.6.js";
export * from "./validators/v1.7.js";
export * from "./validators/v1.8.js";
