// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useState } from "react";
import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { SubmitRun } from "@/pages/SubmitRun";
import { api } from "@/lib/api";
import type { ExperimentBaseline, ExperimentView } from "@/lib/experiments";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ExactTaxonomyField, MemberBaselineField } from "./ExperimentSelectionFields";

type Action = "create" | "attach" | "taxonomy" | "baseline";
const titles: Record<Action, string> = { create: "Create runs", attach: "Attach existing runs", taxonomy: "Select taxonomy", baseline: "Select baseline" };

/** Snapshot the CAS token when the dialog opens; a concurrent edit must not silently retarget it. */
export function ExperimentRunActions({ experiment, taxonomeEnabled, onSuccess }: {
  experiment: ExperimentView; taxonomeEnabled: boolean; onSuccess: (updated: ExperimentView) => void;
}) {
  const [dialog, setDialog] = useState<{ action: Action; experiment: ExperimentView }>();
  const open = (action: Action) => setDialog({ action, experiment });
  return <>
    <Button size="sm" onClick={() => open("create")}>Create runs</Button>
    <Button size="sm" variant="outline" onClick={() => open("attach")}>Attach existing runs</Button>
    {taxonomeEnabled && <Button size="sm" variant="outline" onClick={() => open("taxonomy")}>
      {experiment.revision.taxonomy ? "Change taxonomy" : "Select taxonomy"}
    </Button>}
    {experiment.revision.memberCount ? <Button size="sm" variant="outline" onClick={() => open("baseline")}>
      {experiment.revision.baseline ? "Change baseline" : "Select baseline"}
    </Button> : <span className="text-xs text-muted-foreground">Add runs before selecting a baseline</span>}
    {dialog && <Dialog open onOpenChange={v => { if (!v) setDialog(undefined); }}>
      <DialogContent className="max-h-[90vh] max-w-4xl grid-rows-[auto_minmax(0,1fr)] overflow-hidden">
        <DialogHeader><DialogTitle>{titles[dialog.action]}</DialogTitle>
          <DialogDescription>{dialog.experiment.metadata.name} · revision {dialog.experiment.revision.revisionNumber}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 overflow-y-auto p-2">
          <RunActionForm {...dialog} onClose={() => setDialog(undefined)}
            onSuccess={updated => { setDialog(undefined); onSuccess(updated); }} />
        </div>
      </DialogContent>
    </Dialog>}
  </>;
}

/** Page standalone candidates and exact member versions only while the corresponding picker is open. */
function RunActionForm({ action, experiment, onClose, onSuccess }: {
  action: Action; experiment: ExperimentView; onClose: () => void; onSuccess: (updated: ExperimentView) => void;
}) {
  const id = experiment.experimentId;
  const revision = experiment.revision.experimentRevisionId;
  const execution = experiment.execution.experimentExecutionId;
  const [selected, setSelected] = useState<string[]>([]);
  const [taxonomyRef, setTaxonomy] = useState(experiment.revision.taxonomy?.ref ?? "");
  const [baseline, setBaseline] = useState<ExperimentBaseline | undefined>(experiment.revision.baseline);
  const standalone = useInfiniteQuery({
    queryKey: ["experiment-attach-candidates", experiment.projectId], enabled: action === "attach",
    initialPageParam: undefined as string | undefined, queryFn: ({ pageParam }) => api.listRuns({ after: pageParam, limit: 50 }),
    getNextPageParam: page => page.cursors.next ?? undefined,
  });
  const versions = useInfiniteQuery({
    queryKey: ["experiment-baseline-candidates", experiment.projectId, id, execution], enabled: action === "baseline",
    initialPageParam: 0, queryFn: ({ pageParam }) =>
      api.getExperimentExecution(id, execution, { requestOffset: pageParam, requestLimit: 50 }),
    getNextPageParam: (last, _all, offset) => last.requests.length && offset + last.requests.length < last.requestCount
      ? offset + last.requests.length : undefined,
  });
  const mutation = useMutation({ mutationFn: async () => {
    if (action === "attach") return (await api.updateExperimentRequests("POST", id, {
      expectedExperimentRevisionId: revision, requestIds: selected,
    })).experiment;
    if (action === "taxonomy") return api.setExperimentSelection(id, revision, { taxonomyRef: taxonomyRef.trim() });
    if (action === "baseline" && baseline) return api.setExperimentSelection(id, revision, { baseline });
    throw new Error("Select an exact member profile version");
  }, onSuccess });
  if (action === "create") return <SubmitRun targetExperiment={{ id, revision, onClose, onCreated: onSuccess }} />;
  const error = mutation.error ?? standalone.error ?? versions.error;
  return <div className="space-y-4">
    {action === "attach" && <>
      {standalone.isLoading && <p>Loading runs…</p>}
      {standalone.data?.pages.flatMap(page => page.data).filter(run => !run.experimentId && !run.deletedAt).map(run =>
        <label key={run._id} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={selected.includes(run._id)}
          onChange={event => setSelected(ids => event.target.checked ? [...ids, run._id] : ids.filter(v => v !== run._id))} />
          {run.scenario?.task ?? run._id} · {run.run?.status ?? "pending"} · {run._id}</label>)}
      {standalone.hasNextPage && <Button variant="outline" disabled={standalone.isFetchingNextPage}
        onClick={() => void standalone.fetchNextPage()}>Load more runs</Button>}
    </>}
    {action === "taxonomy" && <ExactTaxonomyField value={taxonomyRef} onChange={setTaxonomy} />}
    {action === "baseline" && <>
      <MemberBaselineField members={versions.data?.pages.flatMap(page => page.requests) ?? []} value={baseline} onChange={setBaseline} />
      {versions.hasNextPage && <Button variant="outline" disabled={versions.isFetchingNextPage}
        onClick={() => void versions.fetchNextPage()}>Load more member versions</Button>}
    </>}
    {error && <p role="alert" className="text-destructive">{error.message}</p>}
    <div className="sticky bottom-0 flex justify-end gap-2 border-t bg-background pt-3">
      <Button variant="outline" onClick={onClose}>Cancel</Button>
      <Button disabled={mutation.isPending || (action === "attach" ? !selected.length : action === "taxonomy" ? !taxonomyRef.trim() : !baseline)}
        onClick={() => mutation.mutate()}>{action === "attach" ? `Attach ${selected.length} ${selected.length === 1 ? "run" : "runs"}` : "Save selection"}</Button>
    </div>
  </div>;
}
