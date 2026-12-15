// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it } from "vitest";
import { runFilterQuery } from "./run-filters";

it("preserves routing selections alongside shared run filters", () => {
  const filters = runFilterQuery(new URLSearchParams({
    routingEngine: "fusion",
    routingTier: "standard,high",
    profile: "baseline",
    experimentId: "experiment",
  }), " task ");

  expect(filters).toMatchObject({
    routingEngine: ["fusion"],
    routingTier: ["standard", "high"],
    profileId: ["baseline"],
    experimentId: "experiment",
    search: "task",
  });
});
