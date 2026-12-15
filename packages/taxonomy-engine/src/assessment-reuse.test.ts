// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { elementReuseKey } from "./assessment-reuse.js";
import { evaluate } from "./engine.js";
import { createHandlerRegistry, type DeterministicHandlerInput } from "./handlers.js";
import { ingestAtifJson } from "./atif/index.js";
import { normalizeTaxonomyDocuments } from "./taxonomy.js";

it("preserves root-aware plugin inputs and does not reuse their results under another catalog", async () => {
  const { atif } = ingestAtifJson(readFileSync(new URL("../conformance/trajectory-taxonomy-format/valid/atif-v17.json", import.meta.url), "utf8"));
  const implementation = vi.fn((input: DeterministicHandlerInput) => ({
    state: "inapplicable", reason: `Catalog ${input.taxonomy.id} is outside this plugin's coverage.`,
  }));
  const handlers = createHandlerRegistry();
  handlers.register({ "local/root-aware": { configSchema: { parse: () => ({}) }, evaluate: implementation } },
    { origin: "local", name: "root-aware", version: "1.0", integrity: "a".repeat(64) });
  const element = { id: "shared", label: "Shared", implementation: { type: "deterministic", handler: "local/root-aware" },
    output: { evidence_roles: { step: { type: "atif.step", description: "Recorded step" } } } };
  const load = (id: string) => normalizeTaxonomyDocuments({ schema_version: "scope/taxonomy/v1", id, version: "1.0.0",
    surfaces: [{ id: "surface-mcp", label: "MCP" }], elements: [element] }, [element], { handlers });
  const a = load("A");
  const b = load("B");
  const [result] = await evaluate({ atif, taxonomy: a }, ["shared"]);
  expect(result).toMatchObject({ status: "succeeded", result: { state: "inapplicable" } });
  expect(implementation.mock.calls[0][0].taxonomy).toMatchObject({ id: "A", digest: a.digest });
  const key = (catalog: typeof a) => elementReuseKey(catalog, catalog.elements[0], "shared@r1", result.input.sha256);
  expect(key(a)).not.toBe(key(b));
});
