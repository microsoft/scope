// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import {
  DEFAULT_JUDGE_MODEL,
  resolveFeedbackModel,
  resolveJudgeModel,
} from "./model-config.js";

describe("Judge model configuration", () => {
  it("pins the default grading and feedback model", () => {
    expect(DEFAULT_JUDGE_MODEL).toBe("gpt-5.4-mini");
    expect(resolveJudgeModel(undefined, {})).toBe("gpt-5.4-mini");
    expect(resolveFeedbackModel(undefined, {})).toBe("gpt-5.4-mini");
  });

  it("preserves explicit constructor and environment precedence", () => {
    const env = {
      JUDGE_MODEL: "judge-env",
      FEEDBACK_MODEL: "feedback-env",
    };

    expect(resolveJudgeModel(undefined, env)).toBe("judge-env");
    expect(resolveFeedbackModel(undefined, env)).toBe("feedback-env");
    expect(resolveJudgeModel("judge-explicit", env)).toBe("judge-explicit");
    expect(resolveFeedbackModel("feedback-explicit", env)).toBe(
      "feedback-explicit",
    );
  });
});
