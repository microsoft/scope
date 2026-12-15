// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { api } from "@/lib/api";
import { profileRevisionLabel, type RepresentedProfileRevision } from "@/lib/represented-profile-revisions";
import type { ProfileVersionDocument, ProfileWithVersion } from "@/types";
import { MemberBaselineField } from "./ExperimentSelectionFields";
import { ProfilePicker } from "./ProfilePicker";
import { Button } from "./ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card";

interface ExperimentProfilesFieldProps {
  profiles: ProfileWithVersion[];
  selected: ProfileVersionDocument[];
  isAvailable: (revision: ProfileVersionDocument) => boolean;
  onChange: (selected: ProfileVersionDocument[]) => void;
  onNewProfile: () => void;
  /** Only a new Experiment may designate a baseline while composing runs. */
  baseline?: { value?: string; onChange: (id?: string) => void };
}

/** Search by profile, then pick an immutable revision. Searching alone never selects a run. */
export function ExperimentProfilesField({
  profiles, selected, isAvailable, onChange, onNewProfile, baseline,
}: ExperimentProfilesFieldProps) {
  const searchId = useId();
  const [profileId, setProfileId] = useState<string | null>(null);
  const profile = profiles.find(row => row._id === profileId);
  const history = useQuery({
    queryKey: ["profile-versions", profileId],
    queryFn: () => api.listProfileVersions(profileId!),
    enabled: !!profile,
  });
  // The catalog already carries the exact head revision; don't wait for history to offer it.
  const revisions = profile ? [profile.version, ...(history.data ?? []).filter(row => row._id !== profile.version._id)]
    .sort((a, b) => b.version - a.version) : [];
  const represented: RepresentedProfileRevision[] = selected.map(revision => ({
    profileId: revision.profileId, profileVersionId: revision._id, version: revision.version,
    name: revision.profileName ?? profiles.find(row => row._id === revision.profileId)?.name,
    nameSource: revision.profileName ? "revision" : "profile", createdAt: revision.createdAt,
  }));

  return <Card>
    <CardHeader>
      <CardTitle><label htmlFor={searchId}>Profiles</label></CardTitle>
      <CardDescription>Which profiles should run this scenario?</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4">
      <div className="flex items-center gap-2">
        <ProfilePicker inputId={searchId} profiles={profiles} selectedProfileId={profileId} onSelect={setProfileId} />
        <Button type="button" variant="outline" className="h-9" onClick={onNewProfile}>
          <Plus className="mr-1 h-4 w-4" />New…
        </Button>
      </div>
      {profile && <div className="space-y-2 rounded-md border p-3">
        <p className="text-sm font-medium">Choose a revision of {profile.name}</p>
        <div className="flex max-h-40 flex-wrap gap-2 overflow-auto">
          {revisions.map(revision => {
            const alreadySelected = selected.some(row => row._id === revision._id);
            const available = isAvailable(revision);
            return <Button key={revision._id} type="button" size="sm" variant="outline"
              aria-label={`Add ${profile.name} · revision ${revision.version}`} disabled={alreadySelected || !available}
              onClick={() => { onChange([...selected, revision]); setProfileId(null); }}>
              Revision {revision.version}{alreadySelected ? " (selected)" : !available ? " (unavailable)" : ""}
            </Button>;
          })}
        </div>
        {history.isError && <p role="alert" className="text-sm text-destructive">Could not load additional revisions.</p>}
      </div>}
      {selected.length > 0 && <>
        <ul aria-label="Selected profile revisions" className="space-y-1">
          {represented.map((row, index) => {
            const label = profileRevisionLabel(row);
            return <li key={row.profileVersionId} className="flex items-center justify-between gap-2 rounded-md border px-3 py-1 text-sm">
              <span>{label}{!isAvailable(selected[index]) && " (unavailable)"}</span>
              <Button type="button" size="icon" variant="ghost" aria-label={`Remove ${label}`}
                onClick={() => onChange(selected.filter(revision => revision._id !== row.profileVersionId))}>
                <X className="h-4 w-4" />
              </Button>
            </li>;
          })}
        </ul>
        {baseline && <MemberBaselineField source={{ kind: "composition", revisions: represented }}
          value={baseline.value} onChange={baseline.onChange} />}
      </>}
    </CardContent>
  </Card>;
}
