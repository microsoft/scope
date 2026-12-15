// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { buildInteractiveReport, createHandlerRegistry, normalizeTaxonomyDocuments } from "taxonomy-engine";
import { exportTaxonomeHtml, exportTaxonomeHtmlInWorker } from "./export.js";
import { savedAnalysisFixture } from "../../taxonomy-engine/src/report-analysis.test-fixtures.js";

/** Real engine output exercises the public export contract, including explicit missing assessments. */
function fixture() {
  const element = { id: "behavior", label: "Behavior", implementation: { type: "prompt", prompt: "Unused" },
    output: { evidence_roles: { step: { type: "atif.step", description: "Recorded step" } } } };
  const taxonomy = normalizeTaxonomyDocuments({
    schema_version: "scope/taxonomy/v1", id: "catalog", version: "1.0.0",
    surfaces: [{ id: "surface", label: "Surface" }], elements: [element],
  }, [element], { handlers: createHandlerRegistry() });
  const run = { id: "attempt", scenario: { id: "scenario", label: "Scenario" }, profile: { id: "base", label: "Recorded A · revision 1" } };
  const otherProfile = { id: "opaque-version", label: "Recorded A · revision 2" };
  const report = buildInteractiveReport({
    title: "Original </script><script>window.injected=true</script>", taxonomy,
    members: [run, { ...run, id: "shared-profile-attempt", profile: otherProfile },
      { ...run, id: "other-attempt", profile: otherProfile, scenario: { id: "other", label: "Other scenario" } }].map(member => ({
      id: member.id, run: member, input: { kind: "invalid", source: "fixture", root: "fixture",
        runId: member.id, error: "No recorded ATIF" },
    })),
    results: [], profiles: [run.profile, otherProfile], baselineProfileId: "base",
  });
  const content = Buffer.from(JSON.stringify(report, null, 2) + "\n");
  return { content, title: report.title, integrity: { sizeBytes: content.length, sha256: createHash("sha256").update(content).digest("hex") } };
}

it("embeds exact original JSON bytes, trusted renderer and inert presentation in one HTML", async () => {
  const { content, integrity } = fixture();
  const presentation = { schema_version: "taxonome/report-presentation/v1",
    primary_outcome: { kind: "imported-gate", metric_key: "select", label: "</script>Task acceptance" } };
  const html = await exportTaxonomeHtml({ content, contentIntegrity: integrity, presentation });
  const embedded = html.match(/id="report-json" type="application\/octet-stream">([^<]+)<\/script>/)?.[1];
  expect(Buffer.from(embedded!, "base64")).toEqual(content);
  const settings = html.match(/id="report-presentation" type="application\/octet-stream">([^<]+)<\/script>/)?.[1];
  expect(JSON.parse(Buffer.from(settings!, "base64").toString())).toEqual(presentation);
  expect(html).not.toContain("<script>window.injected");
  expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+href=/);
  expect(html).toContain(integrity.sha256);
  expect(html).toContain("connect-src 'none'");
});

it("rejects corrupt, invalid or cancelled inputs rather than exporting a misleading report", async () => {
  const { content, integrity } = fixture();
  await expect(exportTaxonomeHtml({ content, contentIntegrity: { ...integrity, sha256: "0".repeat(64) } }))
    .rejects.toThrow("integrity");
  await expect(exportTaxonomeHtml({ content: Buffer.from("{}") })).rejects.toThrow();
  await expect(exportTaxonomeHtml({ content, signal: AbortSignal.abort() })).rejects.toThrow();
});

it("replays current commentary and rejects v1 commentary without rejecting its deterministic input", async () => {
  const { report, json, inputJson } = await savedAnalysisFixture();
  for (const original of [inputJson, json]) {
    const html = await exportTaxonomeHtml({ content: Buffer.from(original) });
    const encoded = html.match(/id="report-json" type="application\/octet-stream">([^<]+)<\/script>/)?.[1];
    expect(Buffer.from(encoded!, "base64").toString("utf8")).toBe(original);
  }
  // The format of the deterministic report has not changed; it is the attached prompt-v1 commentary that is stale.
  report.analysis!.provenance.prompt_version = "taxonome/report-analysis-prompt/v1";
  await expect(exportTaxonomeHtml({ content: Buffer.from(JSON.stringify(report)) })).rejects.toThrow(/stale/i);
});

it("uses the same deterministic export in an isolated memory-bounded worker", async () => {
  const { content, integrity } = fixture();
  const options = { content, contentIntegrity: integrity };
  expect(await exportTaxonomeHtmlInWorker(options)).toEqual(await exportTaxonomeHtml(options));
  const controller = new AbortController();
  const exporting = exportTaxonomeHtmlInWorker({ ...options, signal: controller.signal });
  controller.abort();
  await expect(exporting).rejects.toThrow();
});

it("opens the exported attachment directly offline with safe text and byte-identical source download", async () => {
  const { content, title } = fixture();
  const directory = await mkdtemp(join(tmpdir(), "taxonome-offline-"));
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const path = join(directory, "report.html");
    await writeFile(path, await exportTaxonomeHtmlInWorker({ content }));
    const context = await browser.newContext({ offline: true });
    const network: string[] = [];
    const errors: string[] = [];
    await context.route(/^https?:/, route => { network.push(route.request().url()); return route.abort(); });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(pathToFileURL(path).href);
    await page.waitForFunction(() => document.documentElement.dataset.reportReady === "true");

    // User-authored markup stays inert; retained missing coverage remains navigable without Scope.
    expect(await page.getByRole("heading", { name: title, exact: true }).count()).toBe(1);
    expect(await page.evaluate(() => Reflect.get(window, "injected"))).toBeUndefined();
    // Both selectors matter: revision 2 spans both scenarios, and the first scenario contains both revisions.
    const scenario = page.getByRole("combobox", { name: "Scenario", exact: true });
    const profile = page.getByRole("combobox", { name: "Profile", exact: true });
    const behavior = page.getByRole("combobox", { name: "Behavior", exact: true });
    const trajectories = page.getByRole("combobox", { name: "Evidence trajectory", exact: true }).locator("option");
    const memberIds = () => trajectories.evaluateAll(options => options.map(option => (option as HTMLOptionElement).value).filter(Boolean).sort());
    const allMemberIds = ["attempt", "other-attempt", "shared-profile-attempt"];
    const revisionMemberIds = ["other-attempt", "shared-profile-attempt"];
    expect(await scenario.locator("option:checked").textContent()).toBe("All scenarios");
    expect(await profile.locator("option:checked").innerText()).toBe("All profiles");
    expect(await memberIds()).toEqual(allMemberIds);
    await profile.selectOption({ label: "Recorded A · revision 2" });
    await behavior.selectOption("behavior");
    await expect.poll(memberIds).toEqual(revisionMemberIds);

    // Scenario names are plain row headers; only the separate final-column action filters the report.
    const population = page.getByRole("table", { name: "Population by scenario", exact: true });
    const row = population.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "Scenario", exact: true }) });
    const label = row.getByRole("rowheader");
    expect(await label.getByRole("button").or(label.getByRole("link")).count()).toBe(0);
    await label.click();
    expect(await scenario.inputValue()).toBe("");
    await row.getByRole("cell").last().getByRole("button", { name: "Show only this scenario", exact: true }).click();
    await expect.poll(memberIds).toEqual(["shared-profile-attempt"]);
    expect(await scenario.inputValue()).toBe("scenario");
    expect(await profile.inputValue()).toBe("opaque-version");
    expect(await behavior.inputValue()).toBe("behavior");
    expect(await page.locator("#coverage .population").textContent()).toContain("1 / 3");

    // Clearing just Scenario restores the revision's evidence without reintroducing baseline members.
    await scenario.selectOption({ label: "All scenarios" });
    await expect.poll(memberIds).toEqual(revisionMemberIds);
    expect(await page.locator("#coverage .population").textContent()).toContain("2 / 3");
    expect(await page.getByText("Comparisons within each scenario; rates are not pooled across tasks", { exact: true }).count()).toBe(1);
    await profile.selectOption({ label: "All profiles" });
    await expect.poll(memberIds).toEqual(allMemberIds);
    await page.getByRole("combobox", { name: "Evidence trajectory", exact: true }).selectOption("attempt");
    expect(await page.getByRole("combobox", { name: "Evidence trajectory", exact: true }).inputValue()).toBe("attempt");
    const downloading = page.waitForEvent("download");
    await page.locator("#source-json").click();
    const download = await downloading;
    expect(await readFile((await download.path())!)).toEqual(content);
    expect(network).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
