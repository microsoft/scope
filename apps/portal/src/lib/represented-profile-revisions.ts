// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Never reconstruct the published version ID from the display revision. */
export interface RepresentedProfileRevision {
  profileId: string;
  profileVersionId: string;
  name?: string;
  nameSource?: "revision" | "profile";
  version?: number;
  /** Immutable revision creation timestamp, not the profile or run creation time. */
  createdAt?: string;
}

export interface RepresentedProfilePage {
  data: RepresentedProfileRevision[];
  total: number;
  /** Present even when the saved baseline is outside this filtered page. */
  baseline?: RepresentedProfileRevision;
}

export interface ProfileRevisionQuery {
  search?: string;
  /** Inclusive UTC calendar dates. */
  createdFrom?: string;
  createdTo?: string;
  offset: number;
  limit: number;
}

export type ProfilePickerSource =
  | { kind: "experiment"; projectId: string; id: string; revision: string }
  | { kind: "requests"; requestIds: string[] }
  | { kind: "composition"; revisions: RepresentedProfileRevision[] };

export function profileRevisionLabel(row: RepresentedProfileRevision) {
  const name = row.name ?? "Unknown profile";
  return row.version === undefined || !row.name
    ? `${name} · ${row.version === undefined ? "revision unknown" : `revision ${row.version}`} (${row.profileVersionId})`
    : `${name} · revision ${row.version}`;
}
