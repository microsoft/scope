// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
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

/** Submit just the exact version ID; the API resolves its owner across the full membership. */
export function MemberBaselineField({ members, value, onChange, optional, defaultLabel = "No baseline" }: {
  members: readonly { profileId?: string; profileVersionId?: string }[];
  value?: string; onChange: (versionId?: string) => void; optional?: boolean; defaultLabel?: string;
}) {
  const id = useId();
  const options = new Map<string, string>();
  for (const { profileId, profileVersionId } of members) {
    // Namespace UI keys so even a stored version named "none" remains selectable.
    if (profileId && profileVersionId) options.set(`id:${profileVersionId}`, profileVersionId);
  }
  return <div className="space-y-2">
    <Label htmlFor={id}>Baseline profile version</Label>
    <Select value={value === undefined ? (optional ? "none" : "") : `id:${value}`}
      onValueChange={choice => onChange(options.get(choice))}>
      <SelectTrigger id={id}><SelectValue placeholder="Choose a member profile version" /></SelectTrigger>
      <SelectContent>
        {optional && <SelectItem value="none">{defaultLabel}</SelectItem>}
        {[...options].map(([key, versionId]) => <SelectItem key={key} value={key}>
          {versionId}
        </SelectItem>)}
      </SelectContent>
    </Select>
  </div>;
}
