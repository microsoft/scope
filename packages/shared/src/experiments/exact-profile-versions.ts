// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Db } from "mongodb";
import type { ProfileDocument, ProfileVersionDocument } from "../types/index.js";
import type { ExperimentBaseline } from "./types.js";
import { withRetry } from "../utils/retry.js";

/** Display metadata for a represented version; the stored selector may be a ref or an opaque ID. */
export interface ExactProfileVersion extends ExperimentBaseline {
  name: string;
  /** Older profile versions may only have their owning profile's current display name. */
  nameSource: "revision" | "profile";
  version: number;
  /** Creation of the immutable profile revision, not the Experiment or the profile root. */
  createdAt: Date;
}

/**
 * Read only the exact, project-owned versions requested. Include soft-deleted profile roots
 * for historical display; never substitute a current revision for a missing legacy record.
 */
export async function readExactProfileVersions(db: Db, projectId: string, selections: readonly ExperimentBaseline[]): Promise<ExactProfileVersion[]> {
  const key = (owner: string, id: string) => JSON.stringify([owner, id]);
  const unique = [...new Map(selections.map(s => [key(s.profileId, s.profileVersionId), s])).values()];
  const result: ExactProfileVersion[] = [];
  for (let offset = 0; offset < unique.length; offset += 100) {
    const page = unique.slice(offset, offset + 100);
    const owners = [...new Set(page.map(s => s.profileId))];
    const ids = [...new Set(page.map(s => s.profileVersionId))];
    const [roots, versions] = await Promise.all([
      withRetry(() => db.collection<ProfileDocument>("profiles").find({ projectId, _id: { $in: owners } },
        { projection: { _id: 1, name: 1 } }).toArray()),
      withRetry(() => db.collection<ProfileVersionDocument>("profile-versions").find<
        Pick<ProfileVersionDocument, "_id" | "ref" | "profileId" | "version" | "createdAt"> & { profileName?: string }
      >({
        projectId, profileId: { $in: owners }, $or: [{ _id: { $in: ids } }, { ref: { $in: ids } }],
      }, { projection: { _id: 1, ref: 1, profileId: 1, profileName: 1, version: 1, createdAt: 1 } }).toArray()),
    ]);
    const names = new Map(roots.map(root => [root._id, root.name]));
    const byIdentity = new Map(versions.flatMap(row => [row._id, row.ref].map(id => [key(row.profileId, id), row] as const)));
    for (const selection of page) {
      const version = byIdentity.get(key(selection.profileId, selection.profileVersionId));
      const name = version?.profileName ?? names.get(selection.profileId);
      if (version && name) result.push({ ...selection, name, nameSource: version.profileName ? "revision" : "profile",
        version: version.version, createdAt: version.createdAt });
    }
  }
  return result;
}
