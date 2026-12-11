// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { TaxonomeResultView } from "@/components/TaxonomeResultView";
import { api } from "@/lib/api";
import { getSelectedProjectId } from "@/lib/project-scope";

/** Reading the latest result does not load a history page or any historical blob. */
export function AssessmentHistory({ requestId, runId }: { requestId: string; runId: string }) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string>();
  const key = ["assessment-history", getSelectedProjectId(), requestId, runId];
  const list = useInfiniteQuery({ queryKey: key, enabled: open, initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.listTaxonomyAssessments(requestId, runId, pageParam),
    getNextPageParam: page => page.nextCursor, retry: false });
  const detail = useQuery({ queryKey: [...key, selected], enabled: Boolean(open && selected), retry: false,
    queryFn: () => api.getTaxonomyAssessment(requestId, runId, selected!) });
  const error = list.error ?? detail.error;
  return <section className="space-y-3 rounded-lg border p-4">
    <Button variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>Assessment history</Button>
    {open && <>
      {list.isLoading && <p>Loading assessment history…</p>}
      {list.data?.pages[0]?.data.length === 0 && <p>No assessments have been published for this attempt.</p>}
      <ul className="space-y-2">{list.data?.pages.flatMap(page => page.data).map(entry =>
        <li key={entry.assessmentId}><Button variant="link" onClick={() => setSelected(entry.assessmentId)}>
          {entry.taxonomyRevisionId ?? "Unknown taxonomy revision"} · {entry.outcome} · {entry.assessedAt ?? "Unknown date"}
          {entry.legacy ? " · Legacy" : ""}
        </Button></li>)}</ul>
      {list.hasNextPage && <Button variant="outline" onClick={() => void list.fetchNextPage()}>Load older assessments</Button>}
      {error && <p role="alert">{error.message}</p>}
      {detail.isFetching && <p>Loading selected assessment…</p>}
      {detail.data && <div className="space-y-2 border-t pt-3">
        <p>Assessment <code>{detail.data.assessment.assessmentId}</code> · {detail.data.assessment.outcome}</p>
        {detail.data.assessment.reason && <p>{detail.data.assessment.reason}</p>}
        {detail.data.result && selected && <>
          <Button asChild size="sm" variant="outline"><a href={api.historicalAssessmentContentUrl(requestId, runId, selected)}>
            Download selected result (.json.gz)</a></Button>
          <TaxonomeResultView result={detail.data.result} readOnlyLabel="Historical" />
        </>}
      </div>}
    </>}
  </section>;
}
