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

/** Real engine output exercises the public export contract, including explicit missing assessments. */
function fixture() {
  const element = { id: "behavior", label: "Behavior", implementation: { type: "prompt", prompt: "Unused" },
    output: { evidence_roles: { step: { type: "atif.step", description: "Recorded step" } } } };
  const taxonomy = normalizeTaxonomyDocuments({
    schema_version: "scope/taxonomy/v1", id: "catalog", version: "1.0.0",
    surfaces: [{ id: "surface", label: "Surface" }], elements: [element],
  }, [element], { handlers: createHandlerRegistry() });
  const run = { id: "attempt", scenario: { id: "scenario", label: "Scenario" }, profile: { id: "base", label: "Base" } };
  const report = buildInteractiveReport({
    title: "Original </script><script>window.injected=true</script>", taxonomy,
    members: [{ id: "attempt", run, input: { kind: "invalid", source: "fixture", root: "fixture",
      runId: "attempt", error: "No recorded ATIF" } }],
    results: [], profiles: [run.profile], baselineProfileId: "base",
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
