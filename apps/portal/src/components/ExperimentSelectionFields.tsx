// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { BaselineProfilePicker } from "./profile-table/BaselineProfilePicker";
import { profileRevisionLabel, type ProfilePickerSource, type RepresentedProfileRevision } from "@/lib/represented-profile-revisions";

export { ExactTaxonomyField } from "./ExactTaxonomyField";

/** Before creation, offer only exact revisions represented by the proposed members. */
export function MemberBaselineField({ source, value, onChange, defaultLabel = "No baseline" }: {
  source: Exclude<ProfilePickerSource, { kind: "experiment" }>;
  value?: string; onChange: (versionId?: string) => void; defaultLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<RepresentedProfileRevision>();
  const choice = source.kind === "composition"
    ? source.revisions.find(row => row.profileVersionId === value) : picked;
  const selected = choice?.profileVersionId === value ? choice : undefined;
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button type="button" variant="outline" aria-label="Baseline profile version">
      Baseline: {selected ? profileRevisionLabel(selected) : value ? `Version ${value}` : defaultLabel}
    </Button></DialogTrigger>
    <DialogContent className="max-h-[90vh] max-w-4xl overflow-auto">
      <DialogHeader><DialogTitle>Choose baseline profile</DialogTitle>
        <DialogDescription>Only exact revisions in this selection can be used.</DialogDescription></DialogHeader>
      <BaselineProfilePicker source={source} value={value} onSelect={row => {
        setPicked(row); onChange(row.profileVersionId); setOpen(false);
      }} />
      <div className="sticky bottom-0 flex justify-end gap-2 bg-background pt-2">
        <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
        <Button type="button" onClick={() => { onChange(undefined); setOpen(false); }}>{defaultLabel}</Button>
      </div>
    </DialogContent>
  </Dialog>;
}
