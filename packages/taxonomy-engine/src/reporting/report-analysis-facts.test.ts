// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it } from "vitest";
import { analysisFixture } from "../report-analysis.test-fixtures.js";
import { buildReportAnalysisFacts } from "./report-analysis-facts.js";

it.each([false, true])("retains original attempt ownership with versioned surfaces=%s", async versioned => {
  const report = await analysisFixture();
  if (!versioned) {
    // Equal unversioned inventories merge balance columns but not exact analysis surfaces.
    for (const profile of report.profiles) profile.metadata = { extensions: [] };
  }
  const facts = buildReportAnalysisFacts(report);
  const surfaceByProfile = new Map(facts.surfaces.flatMap(surface =>
    surface.profile_ids.map(profileId => [profileId, surface.id] as const)));
  const attempts = new Map(report.members.map(member => [member.run.id, member.run]));
  const observed: string[] = [];
  for (const cell of facts.context_counts) {
    expect(cell.count).toBe(cell.attempt_ids.length);
    for (const id of cell.attempt_ids) {
      const run = attempts.get(id)!;
      expect(cell.surface_id).toBe(surfaceByProfile.get(run.profile.id));
      expect(cell.scenario_id).toBe(run.scenario.id);
      observed.push(id);
    }
  }
  // Both available and unavailable trajectories keep their attempt identity exactly once.
  expect(observed.sort()).toEqual([...attempts.keys()].sort());
  expect(facts.baseline_surface_id).toBe(surfaceByProfile.get("baseline"));
  expect(facts.surfaces).toHaveLength(versioned ? 2 : 3);
});
