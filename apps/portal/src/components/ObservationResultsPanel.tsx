// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { GATE_METADATA } from "@/lib/gates";
import type { CriterionResult, RunState } from "@/types";

/** Render the evidence from one evaluation scope without treating false as a failed gate. */
function VerdictGroup({ title, results }: { title: string; results: CriterionResult[] }) {
  return (
    <Card>
      <CardHeader><CardTitle className="text-lg">{title}</CardTitle></CardHeader>
      <CardContent>
        <ul className="space-y-3">
          {results.map((result) => (
            <li key={result.criterionId} className="rounded-md border p-3">
              <span className="font-mono text-sm">{result.criterionId}</span>
              <Badge variant="secondary" className="ml-2">
                {!result.evaluated ? "Not evaluated" : result.passed ? "True" : "False"}
              </Badge>
              <p className="mt-2 whitespace-pre-wrap text-sm">
                {result.feedback || "No evidence provided."}
              </p>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

interface ObservationResultsPanelProps {
  /** Attempt being viewed, which may be an immutable historical attempt. */
  attempt: RunState;
  selected: string[];
  /** Only provided for the current attempt; the claim binds retry to the failure shown. */
  onRetry?: (claimId: string) => void;
  retryPending?: boolean;
}

/** A whole-run observation is recorded once; per-iteration ones stay with their turn. */
export function ObservationResultsPanel({ attempt, selected, onRetry, retryPending }: ObservationResultsPanelProps) {
  const handler = attempt.handlerStatus?.["pp-observations"];
  const atif = attempt.handlerStatus?.["pp-atif"];
  const turns = attempt.turns?.filter((turn) => turn.observationResults?.length) ?? [];
  const wholeRun = attempt.observationResults ?? [];
  const blocked = atif?.status === "failed";
  const retryClaim = attempt.status === "done" && atif?.status === "done" && handler?.status === "failed"
    ? handler.claimId
    : undefined;

  return (
    <section aria-label="Observations" className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Observations record evidence after the run. They never steer the agent or change its outcome.
      </p>
      {selected.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          Selected observations: {selected.map((id) => <Badge key={id} variant="outline">{id}</Badge>)}
        </div>
      )}
      <div className="space-y-2 rounded-md border p-3 text-sm">
        <span className="font-mono">pp-observations</span>:{" "}
        {handler?.status ?? (blocked ? "Blocked by failed pp-atif" : "Awaiting dispatch")}
        {handler?.error && <p className="whitespace-pre-wrap text-destructive">{handler.error}</p>}
        {blocked && atif.error && <p className="whitespace-pre-wrap text-destructive">pp-atif: {atif.error}</p>}
        {onRetry && retryClaim && (
          <div>
            <Button size="sm" variant="outline" disabled={retryPending} onClick={() => onRetry(retryClaim)}>
              Retry observations
            </Button>
          </div>
        )}
      </div>
      {wholeRun.length > 0 && <VerdictGroup title="Whole run" results={wholeRun} />}
      {turns.map((turn) => (
        <VerdictGroup
          key={turn.iteration}
          title={`Iteration ${turn.iteration}${turn.gate ? ` · ${GATE_METADATA[turn.gate].label}` : ""}`}
          results={turn.observationResults!}
        />
      ))}
      {!wholeRun.length && !turns.length && <p>No observation results have been recorded for this attempt.</p>}
    </section>
  );
}
