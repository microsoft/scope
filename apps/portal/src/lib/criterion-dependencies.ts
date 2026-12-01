// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { gatesSatisfyInvariant, type GateId } from "./gates";
import type { CriteriaConfig, CriterionKind } from "@/types";

/** Project-local suggestions must belong to the same DAG and satisfy directional gate compatibility. */
export function eligibleDependencies(catalog: CriteriaConfig[], id: string, kind: CriterionKind, gates?: GateId[]) {
  const parents = new Set<string>();
  const children = new Set<string>();
  for (const criterion of catalog) {
    if (criterion.id === id || (criterion.kind ?? "gate") !== kind) continue;
    if (kind === "observation" || gatesSatisfyInvariant(criterion.gates, gates)) parents.add(criterion.id);
    if (kind === "observation" || gatesSatisfyInvariant(gates, criterion.gates)) children.add(criterion.id);
  }
  return { parents, children };
}
