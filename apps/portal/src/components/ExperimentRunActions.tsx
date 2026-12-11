// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { SubmitRun } from "@/pages/SubmitRun";
import { AttachExistingRunsPicker } from "./AttachExistingRunsPicker";
import { api } from "@/lib/api";
import type { ExperimentView } from "@/lib/experiments";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ExactTaxonomyField } from "./ExperimentSelectionFields";
import { BaselineProfilePicker } from "./profile-table/BaselineProfilePicker";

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
  const [taxonomyRef, setTaxonomy] = useState(experiment.revision.taxonomy?.ref ?? "");
  const [baseline, setBaseline] = useState<string>();
  const mutation = useMutation({ mutationFn: async () => {
    if (action === "taxonomy") return api.setExperimentSelection(id, revision, { taxonomyRef: taxonomyRef.trim() });
    if (action === "baseline" && baseline) return api.setExperimentSelection(id, revision, { baseline });
    throw new Error("Select an exact member profile version");
  }, onSuccess });
  if (action === "create") return <SubmitRun targetExperiment={{ id, revision, onClose, onCreated: onSuccess }} />;
  if (action === "attach") return <AttachExistingRunsPicker projectId={experiment.projectId} onCancel={onClose}
    onAttach={async requestIds => {
      const updated = await api.updateExperimentRequests("POST", id, { expectedExperimentRevisionId: revision, requestIds });
      onSuccess(updated.experiment);
    }} />;
  const error = mutation.error;
  return <div className="space-y-4">
    {action === "taxonomy" && <ExactTaxonomyField value={taxonomyRef} onChange={setTaxonomy} />}
    {action === "baseline" && <BaselineProfilePicker source={{ kind: "experiment", projectId: experiment.projectId, id, revision }}
      value={baseline ?? experiment.revision.baseline?.profileVersionId} onSelect={row => setBaseline(row.profileVersionId)} />}
    {error && <p role="alert" className="text-destructive">{error.message}</p>}
    <div className="sticky bottom-0 flex justify-end gap-2 border-t bg-background pt-3">
      <Button variant="outline" onClick={onClose}>Cancel</Button>
      <Button disabled={mutation.isPending || (action === "taxonomy" ? !taxonomyRef.trim() : !baseline)}
        onClick={() => mutation.mutate()}>Save selection</Button>
    </div>
  </div>;
}
