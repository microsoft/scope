// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Db, Document } from "mongodb";
import type { MigrationInterface } from "mongo-migrate-ts";
import { assertNoCompositeDuplicates } from "../cosmos-index-helpers.js";
import { provisionScopedVersions, SCOPED_VERSIONS } from "../report-template-identity.js";

/** Upgrade with old writers drained. Preserve historical version IDs, regardless
 * of whether Cosmos installed 035's global unique index. Never rewrite a pin. */
export class ScopeReportTemplateVersions implements MigrationInterface {
  async up(db: Db): Promise<void> {
    const roots = db.collection("report-templates");
    const target = db.collection<Document>(SCOPED_VERSIONS);
    await provisionScopedVersions(db);
    await assertNoCompositeDuplicates(roots, ["projectId", "id"], "report-templates", "041");

    for await (const version of db.collection("report-template-versions").find()) {
      const root = await roots.findOne({ projectId: version.projectId, id: version.templateId });
      if (!root) throw new Error(`Missing template root for version ${version._id}`);
      const copy = { ...version, templateRootId: String(root._id) };
      // Matching all immutable fields makes reruns safe; a disagreeing copy
      // collides on its primary key rather than overwriting either history.
      await target.updateOne(copy, { $setOnInsert: copy }, { upsert: true });
    }

    for await (const root of roots.find()) {
      const pin = { projectId: root.projectId, templateId: root.id, templateRootId: String(root._id),
        version: root.currentVersion, contentFingerprint: root.contentFingerprint, _id: root.currentVersionId };
      if (!await target.findOne(pin, { projection: { _id: 1 } })) {
        throw new Error(`Missing or inconsistent current version for root ${root._id}`);
      }
      if (root.subject !== "run") continue;
      await db.collection("reports").updateMany({
        projectId: root.projectId, templateId: root.id, requestId: { $exists: true },
        experimentExecutionId: { $exists: false }, deletedAt: { $exists: false },
        status: { $in: ["pending", "generating"] },
        templateVersionId: { $exists: false },
      }, { $set: { templateVersionId: pin._id, templateVersion: pin.version,
        templateContentFingerprint: pin.contentFingerprint } });
    }
    // Some deployments have an operator-created global slug index. Only
    // remove this exact obsolete constraint; don't silently ignore a refusal.
    if (await db.listCollections({ name: "report-templates" }, { nameOnly: true }).hasNext()) {
      for (const index of await roots.listIndexes().toArray()) {
        if (index.unique && JSON.stringify(index.key) === '{"id":1}' && index.name) {
          await roots.dropIndex(index.name);
        }
      }
    }
  }

  async down(): Promise<void> {
    console.log("[041-down] Retaining immutable template history and report pins");
  }
}
