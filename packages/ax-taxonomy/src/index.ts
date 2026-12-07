// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  HandlerRegistry,
  loadTaxonomy,
  normalizePinnedTaxonomy,
  type NormalizedTaxonomy,
} from "taxonomy-engine";
import { discoveredHandler } from "./handlers/discovered/handler.js";
import {
  malformedInvocationHandler,
} from "./handlers/malformed-invocation/handler.js";
import { timeoutHandler } from "./handlers/timeout/handler.js";

export * from "./handlers/discovered/handler.js";
export * from "./handlers/malformed-invocation/handler.js";
export * from "./handlers/timeout/handler.js";

/** Absolute path to the shipped Ax taxonomy manifest. */
export const agentBehaviorTaxonomyPath = fileURLToPath(
  new URL("../taxonomy/taxonomy.yaml", import.meta.url),
);

/**
 * Resolves one catalog fixture beneath the package-owned fixture directory.
 *
 * @param name - Fixture filename such as `inputs.jsonl`.
 */
export function agentBehaviorFixturePath(name: string): string {
  return fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
}

/** Registers the Ax taxonomy's reviewed deterministic handlers explicitly. */
export function registerAgentBehaviorHandlers(
  registry: HandlerRegistry,
): HandlerRegistry {
  registry.register(
    {
      "scope/discovered-v1": discoveredHandler,
      "scope/malformed-invocation-v1": malformedInvocationHandler,
      "scope/timeout-v1": timeoutHandler,
    },
    {
      name: "ax-taxonomy",
      version: "0.1.0",
      origin: "builtin",
      integrity: createHash("sha256")
        .update([
          "scope/discovered-v1",
          "scope/malformed-invocation-v1",
          "scope/timeout-v1",
        ].join("\n"))
        .digest("hex"),
    },
  );
  return registry;
}

/** Creates a registry containing only this catalog's reviewed handlers. */
export function createAgentBehaviorHandlerRegistry(): HandlerRegistry {
  return registerAgentBehaviorHandlers(new HandlerRegistry());
}

/** Validate an exact stored pin with the same reviewed registry at admission and execution. */
export function normalizePinnedAgentBehaviorTaxonomy(
  revision: Parameters<typeof normalizePinnedTaxonomy>[0],
  elements: Parameters<typeof normalizePinnedTaxonomy>[1],
) {
  return normalizePinnedTaxonomy(revision, elements, createAgentBehaviorHandlerRegistry());
}

/** Loads the shipped taxonomy with its catalog-owned deterministic handlers. */
export async function loadAgentBehaviorTaxonomy(): Promise<NormalizedTaxonomy> {
  return loadTaxonomy(agentBehaviorTaxonomyPath, {
    handlers: createAgentBehaviorHandlerRegistry(),
  });
}
