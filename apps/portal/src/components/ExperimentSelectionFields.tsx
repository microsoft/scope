// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { ExperimentBaseline } from "@/lib/experiments";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

/** Free entry permits exact historical refs as well as the suggested catalog heads. */
export function ExactTaxonomyField({ value, onChange }: { value: string; onChange: (ref: string) => void }) {
  const id = useId();
  const roots = useQuery({ queryKey: ["taxonomies"], queryFn: api.listTaxonomies });
  return <div className="space-y-2">
    <Label htmlFor={id}>Exact taxonomy revision</Label>
    <Input id={id} list={`${id}-refs`} placeholder="ax-taxonomy@r1" value={value}
      onChange={event => onChange(event.target.value)} />
    <datalist id={`${id}-refs`}>{roots.data?.filter(root => root.latestRevisionId).map(root =>
      <option key={root._id} value={`${root.id}@r${root.latestRevision}`}>{root.name}</option>)}</datalist>
    {roots.isError && <p role="alert">Catalog suggestions could not be loaded. Enter an exact revision.</p>}
  </div>;
}

/** Offer only complete version pairs from the members shown by the API. */
export function MemberBaselineField({ members, value, onChange, optional, defaultLabel = "No baseline" }: {
  members: readonly { profileId?: string; profileVersionId?: string }[];
  value?: ExperimentBaseline; onChange: (baseline?: ExperimentBaseline) => void; optional?: boolean; defaultLabel?: string;
}) {
  const id = useId();
  const options = new Map<string, ExperimentBaseline>();
  for (const { profileId, profileVersionId } of members) {
    if (profileId && profileVersionId) options.set(profileVersionId, { profileId, profileVersionId });
  }
  return <div className="space-y-2">
    <Label htmlFor={id}>Baseline profile version</Label>
    <Select value={value?.profileVersionId ?? (optional ? "none" : "")}
      onValueChange={version => onChange(options.get(version))}>
      <SelectTrigger id={id}><SelectValue placeholder="Choose a member profile version" /></SelectTrigger>
      <SelectContent>
        {optional && <SelectItem value="none">{defaultLabel}</SelectItem>}
        {[...options.values()].map(item => <SelectItem key={item.profileVersionId} value={item.profileVersionId}>
          {item.profileVersionId}
        </SelectItem>)}
      </SelectContent>
    </Select>
  </div>;
}
