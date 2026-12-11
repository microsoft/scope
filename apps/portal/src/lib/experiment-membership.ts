// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Run } from "@/types";

export interface ExistingRunMembershipEligibility {
  eligible: boolean;
  assignedCount: number;
  reason?: string;
}

export function getExistingRunMembershipEligibility(
  selectedIds: ReadonlySet<string>,
  loadedSelectedRuns: Run[],
): ExistingRunMembershipEligibility {
  if (selectedIds.size === 0) {
    return { eligible: false, assignedCount: 0, reason: "Select at least one run." };
  }
  if (loadedSelectedRuns.length !== selectedIds.size) {
    return {
      eligible: false,
      assignedCount: 0,
      reason: "Return to the page where every selected run is visible to verify eligibility.",
    };
  }
  const assignedCount = loadedSelectedRuns.filter((run) => Boolean(run.experimentId)).length;
  const missingProfile = loadedSelectedRuns.filter((run) => !run.profileId || !run.profileVersionId).length;
  const reasons: string[] = [];
  if (assignedCount > 0) {
    reasons.push(`${assignedCount} selected run${assignedCount === 1 ? " is" : "s are"} already assigned to an Experiment.`);
  }
  if (missingProfile > 0) {
    reasons.push(`${missingProfile} selected run${missingProfile === 1 ? " lacks" : "s lack"} a recorded profile or exact profile revision.`);
  }
  if (loadedSelectedRuns.some((run) => !run.run?._id || run.deletedAt)) {
    reasons.push("Only undeleted runs with a current attempt can enter an Experiment.");
  }
  if (reasons.length) return { eligible: false, assignedCount, reason: reasons.join(" ") };
  return { eligible: true, assignedCount: 0 };
}
