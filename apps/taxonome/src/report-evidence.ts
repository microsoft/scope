// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Reads only an explicitly recorded assessment-level reason, never trace text or aliases. */
export function findingExplanation(result: unknown): { recorded: boolean; text: string } {
  const reason = result !== null && typeof result === "object" && "reason" in result ? result.reason : undefined;
  return typeof reason === "string" && reason.trim()
    ? { recorded: true, text: reason }
    : { recorded: false, text: "Explanation not recorded. This historical assessment format may contain citations without an evaluator explanation. Cited evidence is not itself an explanation." };
}

/** Evaluator execution and behavioral verdict are different dimensions. */
export function findingVerdict(evaluation: { status: string; result?: { state: string; observed?: boolean } }): string {
  if (evaluation.status !== "succeeded") return "Evaluation failed";
  if (evaluation.result?.state !== "completed") return evaluation.result?.state ?? "Result unavailable";
  return evaluation.result.observed ? "Observed" : "Not observed";
}

/** Evidence links are inert unless they are ordinary web URLs without embedded credentials. */
export function safeEvidenceUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return undefined;
  try {
    const url = new URL(value);
    return url.username || url.password ? undefined : url.href;
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

/** Describes the recorded evidence role, without interpreting the cited source content. */
export function evidenceRoleLabel(role: string): string {
  const labels: Record<string, string> = {
    returned_content: "What the source said",
    misuse: "What the agent subsequently did",
    discovery: "Recorded discovery",
    invocation: "Recorded invocation",
    opportunity: "Recorded opportunity",
    timeout: "Recorded timeout",
  };
  return labels[role] ?? role.replaceAll("_", " ");
}
