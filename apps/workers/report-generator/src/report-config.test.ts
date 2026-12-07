// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import {
  DEFAULT_REPORT_MODEL,
  resolveReportModel,
} from "./report-config.js";

describe("report generator model configuration", () => {
  it("pins the default report model", () => {
    expect(DEFAULT_REPORT_MODEL).toBe("gpt-5.4-mini");
    expect(resolveReportModel({})).toBe("gpt-5.4-mini");
  });

  it("preserves an explicit REPORT_MODEL override", () => {
    expect(resolveReportModel({ REPORT_MODEL: "configured-model" })).toBe(
      "configured-model",
    );
  });
});
