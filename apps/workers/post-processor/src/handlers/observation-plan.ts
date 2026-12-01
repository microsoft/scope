// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { DependencyGraph, type CriteriaConfig, type CriterionResult } from "shared";
import type { HandlerContext } from "../types.js";

type Observation = Pick<CriteriaConfig, "id" | "dependsOn" | "subject">;
/** One whole-run verdict or a verdict specific to a 1-based iteration. */
export type ObservationScope = "run" | number;

interface PlannedObservation extends Observation {
  /** Evidence scopes required to judge this observation or its selected descendants. */
  scopes: Set<ObservationScope>;
}

/** Project-scoped breadth-first lookup: fetch only the selected observations
 * and their ancestors, one query per frontier rather than one query per node. */
async function loadClosure(
  collection: HandlerContext["criteriaCollection"], projectId: string, selected: string[],
): Promise<DependencyGraph<Observation>> {
  const found = new Map<string, Observation>();
  let frontier = new Set(selected);
  while (frontier.size > 0) {
    const observations = await collection.find<Observation>(
      { projectId, kind: "observation", deletedAt: { $exists: false }, id: { $in: [...frontier] } },
      { projection: { _id: 0, id: 1, subject: 1, dependsOn: 1 } },
    ).toArray();
    for (const obs of observations) found.set(obs.id, obs);
    for (const id of frontier) {
      if (!found.has(id)) throw new Error(`Active observation '${id}' not found in project '${projectId}'`);
    }
    frontier = new Set(observations.flatMap((o) => o.dependsOn ?? []).filter((id) => !found.has(id)));
  }
  return new DependencyGraph([...found.values()]);
}

/** A run parent is shared by all children. A turn parent contributes just the
 * matching turn to a turn child, but contributes every turn to a run child. */
function prerequisiteScopes(
  parent: Observation, childScope: ObservationScope, iterations: number[],
): ObservationScope[] {
  if (parent.subject !== "iteration") return ["run"];
  return childScope === "run" ? iterations : [childScope];
}

/** Resolve the entire DAG before partitioning it into evidence scopes.
 * Each wave contains only peers whose dependencies are in previous waves. */
export async function planObservations(
  collection: HandlerContext["criteriaCollection"], projectId: string, selected: string[],
  iterations: number[], onlyIteration?: number,
) {
  const graph = await loadClosure(collection, projectId, selected);
  const plan = new Map<string, PlannedObservation>();
  const depth = new Map<string, number>();
  const waves: PlannedObservation[][] = [];

  for (const id of graph.topologicalSort()) {
    const node: PlannedObservation = { ...graph.getNode(id)!, scopes: new Set() };
    const level = Math.max(0, ...(node.dependsOn ?? []).map((p) => depth.get(p)! + 1));
    depth.set(id, level);
    (waves[level] ??= []).push(node);
    plan.set(id, node);
  }

  // A targeted dispatch selects turn observations only. Still include every
  // scope *needed* by those observations, e.g. a whole-run grandparent.
  for (const id of selected) {
    const node = plan.get(id)!;
    if (node.subject === "iteration") {
      for (const n of iterations) {
        if (onlyIteration === undefined || n === onlyIteration) node.scopes.add(n);
      }
    } else if (onlyIteration === undefined) {
      node.scopes.add("run");
    }
  }
  for (const node of [...plan.values()].reverse()) {
    for (const parentId of node.dependsOn ?? []) {
      const parent = plan.get(parentId)!;
      for (const scope of node.scopes) {
        for (const required of prerequisiteScopes(parent, scope, iterations)) parent.scopes.add(required);
      }
    }
  }
  return { waves, plan };
}

/** Only this attempt's newly computed verdicts may satisfy a prerequisite.
 * An iteration-to-run edge with conflicting evidence needs an author-defined
 * aggregation (any/all/etc.); never invent one or rejudge the parent. */
export function unmetPrerequisite(
  node: PlannedObservation, scope: ObservationScope, plan: Map<string, PlannedObservation>,
  iterations: number[], results: Map<ObservationScope, Map<string, CriterionResult>>,
): string | undefined {
  for (const parentId of node.dependsOn ?? []) {
    const scopes = prerequisiteScopes(plan.get(parentId)!, scope, iterations);
    const verdicts = scopes.map((s) => results.get(s)?.get(parentId));
    if (verdicts.some((v) => !v?.evaluated)) return `Prerequisite '${parentId}' was not evaluated in every required scope`;
    const passed = verdicts.filter((v) => v?.passed).length;
    if (passed === 0) return `Prerequisite '${parentId}' failed`;
    if (passed !== verdicts.length) return `Prerequisite '${parentId}' has mixed iteration verdicts; no run aggregation policy is defined`;
  }
  return undefined;
}
