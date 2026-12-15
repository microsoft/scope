// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { RunFilterParams } from "@/lib/api";
import type { IterationOp } from "@/types";

/** URL-form filter names are also used by the local dialog, without touching its host URL. */
export function selectedFilterValues(params: URLSearchParams, key: string): string[] {
  return (params.get(key) ?? "").split(",").filter(Boolean);
}

/** Map both hosts' controls to the same whole-dataset list query. Dates include the full local day. */
export function runFilterQuery(params: URLSearchParams, search: string): RunFilterParams {
  const multi = (key: string) => {
    const values = selectedFilterValues(params, key);
    return values.length ? values : undefined;
  };
  const dateFrom = params.get("dateFrom");
  const dateTo = params.get("dateTo");
  const turns = params.get("turns");
  const maxIter = params.get("maxIter");
  return {
    search: search.trim() || undefined,
    worker: multi("worker"),
    status: multi("status"),
    outcome: multi("outcome"),
    model: multi("model"),
    routingEngine: multi("routingEngine"),
    routingTier: multi("routingTier"),
    os: multi("os"),
    priority: multi("priority"),
    agentVersion: multi("version"),
    profileId: multi("profile"),
    taskPromptId: params.get("taskPromptId") || undefined,
    experimentId: params.get("experimentId") || undefined,
    submissionId: params.get("submissionId") || undefined,
    criteria: params.get("criteria") || undefined,
    createdAfter: dateFrom ? new Date(`${dateFrom}T00:00:00.000`).toISOString() : undefined,
    createdBefore: dateTo ? new Date(`${dateTo}T23:59:59.999`).toISOString() : undefined,
    turns: turns ? Number(turns) : undefined,
    turnsOp: turns ? (params.get("turnsOp") ?? "gte") as IterationOp : undefined,
    maxIterations: maxIter ? Number(maxIter) : undefined,
    maxIterationsOp: maxIter ? (params.get("maxIterOp") ?? "gte") as IterationOp : undefined,
  };
}
