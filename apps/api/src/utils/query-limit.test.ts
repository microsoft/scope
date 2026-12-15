// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { parseQueryLimit } from "./query-limit.js";

describe("parseQueryLimit", () => {
  it("uses the default when the value is missing", () => {
    expect(parseQueryLimit(undefined, 50, 200)).toBe(50);
  });

  it("uses the default when the value is not a number", () => {
    expect(parseQueryLimit("abc", 50, 200)).toBe(50);
    expect(parseQueryLimit("", 50, 200)).toBe(50);
  });

  it("clamps to the range [1, max]", () => {
    expect(parseQueryLimit("0", 50, 200)).toBe(1);
    expect(parseQueryLimit("-5", 50, 200)).toBe(1);
    expect(parseQueryLimit("500", 50, 200)).toBe(200);
    expect(parseQueryLimit("25", 50, 200)).toBe(25);
  });
});
