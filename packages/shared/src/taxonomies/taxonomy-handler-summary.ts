// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { RunState } from "../types/types.js";

export type TaxonomyStatusValue =
  | "pending"
  | "queued"
  | "processing"
  | "not-evaluable"
  | "done"
  | "failed";

export interface TaxonomyHandlerSummary {
  status: TaxonomyStatusValue;
  updatedAt?: Date;
  error?: string;
  resultAvailable: boolean;
}

/**
 * Legacy schedulers stamped pp-taxonomy on ordinary runs as a no-op. A handler
 * row alone is not evidence that the run was selected for taxonomy evaluation.
 */
export function taxonomyHandlerSummary(
  run: Pick<RunState, "handlerStatus" | "taxonomyEvaluation" | "taxonomyNotEvaluable" | "taxonomyTarget"> | undefined,
  taxonomyExpected: string | boolean = false,
): TaxonomyHandlerSummary | undefined {
  if (!run) return undefined;
  const target = run.taxonomyTarget?.taxonomyRevisionId;
  const selection = typeof taxonomyExpected === "string" ? taxonomyExpected : target;
  const result = run.taxonomyEvaluation;
  const noInput = run.taxonomyNotEvaluable;
  if (!taxonomyExpected && !selection && !result && !noInput) return undefined;

  // An execution's requested pin supersedes the scheduler target on the run.
  const resultAvailable = Boolean(result && (!selection || result.taxonomyRevisionId === selection));
  if (!resultAvailable && noInput && (!selection || noInput.taxonomyRevisionId === selection)) {
    return { status: "not-evaluable", resultAvailable: false };
  }
  const handler = run.handlerStatus?.["pp-taxonomy"];
  const wrongTarget = selection && target && target !== selection;
  const staleCompletion = handler?.status === "done" && !resultAvailable && (!target || result || noInput);
  if (!handler || wrongTarget || staleCompletion) {
    return { status: resultAvailable ? "done" : "pending", resultAvailable };
  }

  return {
    status: handler.status,
    ...(handler.updatedAt ? { updatedAt: handler.updatedAt } : {}),
    ...(handler.error ? { error: handler.error } : {}),
    resultAvailable,
  };
}
