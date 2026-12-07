// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import {
  DEFAULT_READOUT_MODEL,
  resolveReadoutModel,
} from "./readout-config.js";

describe("readout model configuration", () => {
  it("pins the default readout model", () => {
    expect(DEFAULT_READOUT_MODEL).toBe("gpt-5.4");
    expect(resolveReadoutModel({})).toBe("gpt-5.4");
  });

  it("preserves an explicit READOUT_MODEL override", () => {
    expect(resolveReadoutModel({ READOUT_MODEL: "configured-model" })).toBe(
      "configured-model",
    );
  });
});
