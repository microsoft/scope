// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ChevronDown, Clock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { TaxonomeResultView } from "@/components/TaxonomeResultView";
import { TaxonomyStatus } from "@/components/TaxonomyStatus";
import { api } from "@/lib/api";
import type { AssessmentSummary } from "@/lib/experiments";
import { formatDate } from "@/lib/utils";
import type { RunState, TaxonomyHandlerSummary } from "@/types";

interface Props {
  requestId: string;
  runId: string;
  projectId?: string;
  summary: TaxonomyHandlerSummary;
  reference?: RunState["taxonomyEvaluation"];
  /** Omitted to follow this attempt's active publication. */
  selected?: string;
  onSelect: (id?: string) => void;
  latestLabel?: "Historical" | "Deleted";
}

/** Missing legacy metadata is explicit rather than presenting the internal UUID as a taxonomy name. */
function revisionLabel(entry: AssessmentSummary) {
  return entry.taxonomyRef ?? (entry.legacy ? "Legacy assessment" : "Unknown taxonomy revision");
}

/** One result panel for the active attempt. The picker fetches metadata; only selection opens a stored result. */
export function AssessmentHistory({ requestId, runId, projectId, summary, reference, selected, onSelect, latestLabel }: Props) {
  const [open, setOpen] = useState(false);
  const key = ["assessment-history", projectId, requestId, runId];
  const list = useInfiniteQuery({
    queryKey: key, enabled: open && Boolean(projectId), initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.listTaxonomyAssessments(requestId, runId, projectId!, pageParam),
    getNextPageParam: page => page.nextCursor, retry: false,
  });
  const saved = useQuery({ queryKey: [...key, selected], enabled: Boolean(projectId && selected), retry: false,
    queryFn: () => api.getTaxonomyAssessment(requestId, runId, projectId!, selected!) });
  const latest = useQuery({ queryKey: ["taxonomy-evaluation-json", projectId, requestId, runId, reference?.contentSha256],
    enabled: !selected && Boolean(reference), queryFn: () => api.getTaxonomyEvaluationJson(requestId, runId), retry: false });
  const entries = list.data?.pages.flatMap(page => page.data) ?? [];
  const entry = saved.data?.assessment ?? entries.find(e => e.assessmentId === selected);
  const choose = (id?: string) => { setOpen(false); onSelect(id); };
  const selectedStatus = entry && { status: entry.outcome === "completed" ? "done" as const : entry.outcome,
    resultAvailable: entry.resultAvailable };
  return <>
    <section className="space-y-3 rounded-lg border p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-lg font-medium">Taxonome evaluation</h3>
          <p className="text-sm text-muted-foreground">Full SDK result for this exact run attempt.</p>
        </div>
        {projectId && <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button size="sm" variant="outline" aria-label="Assessment history" className="gap-1.5">
              <Clock className="size-4" />{selected ? (entry ? revisionLabel(entry) : "Saved assessment") : "Latest assessment"}
              <ChevronDown className="size-4" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" aria-label="Assessments for this attempt" className="max-h-72 w-80 overflow-y-auto p-1">
            {list.isLoading && <p className="p-2">Loading assessment history…</p>}
            {list.isError && <p role="alert">{list.error.message}</p>}
            {list.isSuccess && !entries.length && <p className="p-2">No assessments have been published for this attempt.</p>}
            {entries.map((item, index) => {
              const active = selected ? selected === item.assessmentId : index === 0;
              return <button type="button" key={item.assessmentId} aria-pressed={active}
                className={`block w-full rounded px-2 py-1.5 text-left text-sm hover:bg-accent ${active ? "bg-accent" : ""}`}
                onClick={() => choose(item.assessmentId)}>
                <span className="flex items-center justify-between gap-2">
                  <strong>{revisionLabel(item)}</strong>{index === 0 && <Badge variant="outline">Latest published</Badge>}
                </span>
                <span className="text-xs text-muted-foreground">
                  {item.outcome} · {item.assessedAt ? formatDate(item.assessedAt) : "Date not recorded"}
                </span>
              </button>;
            })}
            {list.hasNextPage && <Button variant="ghost" size="sm" disabled={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}>Load older assessments</Button>}
          </PopoverContent>
        </Popover>}
      </div>
      {selected && <div className="flex flex-wrap items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm">
        <Clock className="size-4" /> Viewing saved assessment{entry ? `: ${revisionLabel(entry)}` : ""}.
        <button type="button" className="font-medium underline" onClick={() => choose()}>View latest assessment</button>
      </div>}
      <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
        {selected ? <>
          {selectedStatus && <TaxonomyStatus summary={selectedStatus} />}
          {entry?.reason && <span>{entry.reason}</span>}
          {saved.data?.result && projectId && <Button asChild size="sm" variant="outline">
            <a href={api.historicalAssessmentContentUrl(requestId, runId, projectId, selected)}>Download selected result (.json.gz)</a>
          </Button>}
        </> : <>
          <TaxonomyStatus summary={summary} />
          {reference && <>
            <span>{reference.schemaVersion}</span><span>{reference.sizeBytes.toLocaleString()} bytes</span>
            <span className="font-mono">{reference.contentSha256.slice(0, 12)}</span>
            <Button asChild size="sm" variant="outline">
              <a href={`/api/v1/requests/${encodeURIComponent(requestId)}/runs/${encodeURIComponent(runId)}/taxonomy-evaluation/content`}>Download JSON</a>
            </Button>
          </>}
        </>}
      </div>
    </section>
    {selected
      ? !projectId ? <p role="alert">Cannot load a saved assessment without its project.</p>
        : (saved.isLoading || saved.isError || saved.data?.result) && <TaxonomeResultView
          result={saved.data?.result} loading={saved.isLoading} error={saved.error?.message} readOnlyLabel="Historical" />
      : reference && <TaxonomeResultView result={latest.data} loading={latest.isLoading} error={latest.error?.message} readOnlyLabel={latestLabel} />}
  </>;
}
