// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { readoutRunSchema, type ExperimentReadout, type ReadoutCounts, type ReadoutRun } from "shared";
import { READOUT_LIMITS as L } from "./readout-limits.js";

export type ManifestRun = Omit<ReadoutRun, "trajectoryHighlights" | "counts"> & { counts: ReadoutCounts };
type ProfileRollup = NonNullable<ExperimentReadout["profiles"][number]["rollup"]>;
type Totals = ProfileRollup & { counts: ReadoutCounts };

/** JSON-safe evidence for synthesis: exact counts, but rollups only for profiles in the preview. */
export interface Population {
  totals: Totals;
  profiles: { profileId?: string; rollup: ProfileRollup }[];
}

/** Not a downloadable readout: the authoritative arrays must be written from the complete manifest. */
export interface ReadoutNarrative extends Omit<ExperimentReadout, "runs" | "profiles"> {
  runPreview: ExperimentReadout["runs"];
  profilePreview: ExperimentReadout["profiles"];
}

export function emptyCounts(): ReadoutCounts {
  return { turns: 0, passedTurns: 0, recordedTrajectories: 0, criteriaPassed: 0, criteriaFailed: 0, criteriaSkipped: 0 };
}

function emptyRollup(): ProfileRollup {
  return { totalRuns: 0, succeededRuns: 0, failedRuns: 0, finishedRuns: 0 };
}

function countOutcome(rollup: ProfileRollup, member: ManifestRun): void {
  rollup.totalRuns++;
  if (member.outcome === "failed") rollup.failedRuns++;
  if (member.outcome === "succeeded") rollup.succeededRuns++;
  if (member.outcome === "finished") rollup.finishedRuns++;
}

function countMember(totals: Totals, member: ManifestRun): void {
  countOutcome(totals, member);
  for (const key of Object.keys(totals.counts) as (keyof ReadoutCounts)[]) totals.counts[key] += member.counts[key];
}

/** The evaluation adapter also accepts small JSON fixtures containing their complete manifest. */
export function inlinePopulation(members: ManifestRun[]): Population {
  const totals = { ...emptyRollup(), counts: emptyCounts() };
  const profiles = new Map<string | undefined, ProfileRollup>();
  for (const member of members) {
    countMember(totals, member);
    const rollup = profiles.get(member.profileId) ?? emptyRollup();
    countOutcome(rollup, member);
    profiles.set(member.profileId, rollup);
  }
  return { totals, profiles: [...profiles].map(([profileId, rollup]) => ({ profileId, rollup })) };
}

/** Private scratch data, never a published database or artifact. Both population-sized indexes live on disk. */
export class ReadoutManifest {
  readonly preview: ManifestRun[] = [];
  private readonly totals: Totals = { ...emptyRollup(), counts: emptyCounts() };
  private readonly insert;
  private readonly countProfile;
  private finished = false;

  private constructor(private readonly db: DatabaseSync) {
    db.exec(`
      PRAGMA cache_size=-2048; PRAGMA temp_store=FILE; PRAGMA journal_mode=OFF;
      CREATE TABLE members (position INTEGER PRIMARY KEY, request TEXT UNIQUE NOT NULL, profile TEXT NOT NULL, record TEXT NOT NULL);
      CREATE INDEX by_profile ON members(profile, position);
      CREATE TABLE profiles (id TEXT UNIQUE NOT NULL, total INTEGER, succeeded INTEGER, failed INTEGER, finished INTEGER);
      BEGIN;
    `);
    this.insert = db.prepare("INSERT INTO members VALUES (?, ?, ?, ?)");
    this.countProfile = db.prepare(`INSERT INTO profiles VALUES (?, 1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET total=total+1, succeeded=succeeded+excluded.succeeded,
        failed=failed+excluded.failed, finished=finished+excluded.finished`);
  }

  /** Scope both database and directory lifetime to the operation, including cancellation or a failed upload. */
  static async use<T>(work: (manifest: ReadoutManifest) => Promise<T>): Promise<T> {
    const { DatabaseSync } = await import("node:sqlite");
    const dir = await mkdtemp(join(tmpdir(), "scope-readout-"));
    try {
      const db = new DatabaseSync(join(dir, "manifest.db"));
      try {
        return await work(new ReadoutManifest(db));
      } finally {
        db.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  append(member: ManifestRun): void {
    if (this.finished) throw new Error("Cannot append to a finalized readout manifest");
    // Node 22's SQLite TEXT reader stops at NUL. JSON keys preserve the exact
    // string (including escaped control characters) for grouping and replay.
    const profile = JSON.stringify(member.profileId ?? "");
    const record = readoutRunSchema.parse({ ...member, evidenceSampled: false, trajectoryHighlights: [] });
    this.insert.run(this.totals.totalRuns, JSON.stringify(member.requestId), profile, JSON.stringify(record));
    this.countProfile.run(profile, Number(member.outcome === "succeeded"), Number(member.outcome === "failed"), Number(member.outcome === "finished"));
    countMember(this.totals, member);
    if (this.preview.length < L.previewMembers) this.preview.push(member);
  }

  finish(): Population {
    if (this.finished) throw new Error("Readout manifest was already finalized");
    this.db.exec("COMMIT");
    this.finished = true;
    const lookup = this.db.prepare("SELECT total, succeeded, failed, finished FROM profiles WHERE id=?");
    return {
      totals: this.totals,
      profiles: [...new Set(this.preview.map((member) => member.profileId))].map((profileId) => ({
        profileId, rollup: profileRollup(lookup.get(JSON.stringify(profileId ?? ""))!),
      })),
    };
  }

  /** Emit the same v1 JSON (including full profile memberships) with bounded fragments and backpressure. */
  structuredJson(readout: ReadoutNarrative): Readable {
    if (!this.finished) throw new Error("Readout manifest is not finalized");
    if (readout.summary.totalRuns !== this.totals.totalRuns) throw new Error("Readout population changed before publication");
    return Readable.from(jsonBlocks(this.jsonFragments(readout)), { objectMode: false, highWaterMark: L.streamBytes });
  }

  private *jsonFragments(readout: ReadoutNarrative): Generator<string> {
    const { meta, summary, actions, findings, profilePreview, runPreview } = readout;
    const summaries = new Map(profilePreview.map((entry) => [entry.profileId ?? "", entry.summary]));
    const decoratedRuns = new Map(runPreview.map((entry) => [JSON.stringify(entry.requestId), entry]));
    yield `{"meta":${JSON.stringify(meta)},"summary":${JSON.stringify(summary)},"profiles":[\n`;
    const requests = this.db.prepare("SELECT request FROM members WHERE profile=? ORDER BY position");
    let firstProfile = true;
    for (const row of this.db.prepare("SELECT * FROM profiles ORDER BY rowid").iterate()) {
      if (!firstProfile) yield ",\n";
      firstProfile = false;
      const id: string = JSON.parse(String(row.id));
      const rollup = profileRollup(row);
      const label = summaries.get(id) ?? defaultProfileSummary(rollup.totalRuns);
      yield `{${id ? `"profileId":${JSON.stringify(id)},` : ""}"summary":${JSON.stringify(label)},"rollup":${JSON.stringify(rollup)},"requestIds":[\n`;
      let firstRequest = true;
      for (const member of requests.iterate(row.id)) {
        yield `${firstRequest ? "" : ",\n"}${String(member.request)}`;
        firstRequest = false;
      }
      yield "\n]}";
    }
    yield '\n],"runs":[\n';
    for (const row of this.db.prepare("SELECT position, request, record FROM members ORDER BY position").iterate()) {
      const decorated = decoratedRuns.get(String(row.request));
      // Records were encoded here in append(); unsampled members receive no model-authored claims.
      yield `${row.position ? ",\n" : ""}${decorated ? JSON.stringify(decorated) : String(row.record)}`;
    }
    yield `\n],"findings":${JSON.stringify(findings)},"actions":${JSON.stringify(actions)}}`;
  }
}

export function defaultProfileSummary(count: number): string {
  return `${count} exact-vector run${count === 1 ? "" : "s"}.`;
}

function profileRollup(row: Record<string, unknown>): ProfileRollup {
  return { totalRuns: Number(row.total), succeededRuns: Number(row.succeeded), failedRuns: Number(row.failed), finishedRuns: Number(row.finished) };
}

/** Bound encoded bytes, including long UTF-8/escaped strings, independently of vector size. */
function *jsonBlocks(parts: Iterable<string>): Generator<Buffer> {
  let block = Buffer.allocUnsafe(L.streamBytes);
  let used = 0;
  for (const part of parts) {
    const bytes = Buffer.from(part);
    for (let offset = 0; offset < bytes.length;) {
      const copied = bytes.copy(block, used, offset);
      used += copied;
      offset += copied;
      if (used === block.length) {
        yield block;
        block = Buffer.allocUnsafe(L.streamBytes);
        used = 0;
      }
    }
  }
  if (used) yield block.subarray(0, used);
}
