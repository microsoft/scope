// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { z } from "zod";
import { rootScopeSchema, stepScopeSchema, toolCallScopeSchema } from "./scope-extensions.js";

it("publishes the accepted input schema for every extra.scope location", async () => {
  const file = new URL("../../../../website/src/data/atif-scope-schemas.json", import.meta.url);
  const published: unknown = JSON.parse(await readFile(file, "utf8"));
  expect(published, "In website/, run pnpm refresh:atif-scope").toEqual({
    trajectory: z.toJSONSchema(rootScopeSchema, { io: "input" }),
    step: z.toJSONSchema(stepScopeSchema, { io: "input" }),
    toolCall: z.toJSONSchema(toolCallScopeSchema, { io: "input" }),
  });
});
