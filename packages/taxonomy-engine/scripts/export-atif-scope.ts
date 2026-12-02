// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { writeFile } from "node:fs/promises";
import { z } from "zod";
import { rootScopeSchema, stepScopeSchema, toolCallScopeSchema } from "../src/atif/scope-extensions.js";

// Document what an ATIF producer may *supply*, not the object after defaults are filled in.
const locations = { trajectory: rootScopeSchema, step: stepScopeSchema, toolCall: toolCallScopeSchema };
const schemas = Object.fromEntries(Object.entries(locations).map(([location, validator]) => [
  location, z.toJSONSchema(validator, { io: "input", cycles: "throw" }),
]));
const destination = new URL("../../../website/src/data/atif-scope-schemas.json", import.meta.url);
await writeFile(destination, `${JSON.stringify(schemas, null, 2)}\n`);
