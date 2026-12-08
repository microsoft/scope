// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { buildInteractiveReport, createHandlerRegistry, createInputIdentity, ingestAtifJson, loadTaxonomy } from "../../taxonomy-engine/src/index.js";
import type { TaxonomeReportView } from "./index.js";

declare global {
  interface Window {
    reportViews: Record<string, TaxonomeReportView>;
    mountReport: (id: string, theme: "light" | "dark", initialFinding?: string) => Promise<void>;
  }
}

/** One validated finding exercises the real trusted Markdown/runtime, without model calls. */
async function fixture() {
  const root = new URL("../../taxonomy-engine/conformance/trajectory-taxonomy-format/valid/", import.meta.url);
  const taxonomy = await loadTaxonomy(fileURLToPath(new URL("taxonomy.yaml", root)), { handlers: createHandlerRegistry() });
  const atif = ingestAtifJson(await readFile(new URL("atif-v17.json", root), "utf8")).atif;
  const run = { id: "attempt", profile: { id: "baseline", label: "Baseline" }, scenario: { id: "scenario", label: "Scenario" } };
  return buildInteractiveReport({
    title: "Trusted <script>not executable</script>", taxonomy, baselineProfileId: "baseline",
    profiles: [run.profile], members: [{ id: "member", run, input: { atif, source: "fixture" } }],
    directions: { malformed: "lower" },
    results: [{ run, results: [{
      schema_version: "scope/taxonomy-evaluation/v1",
      taxonomy: { id: taxonomy.id, version: taxonomy.version, digest: taxonomy.digest },
      element: { id: "malformed", label: taxonomy.elementById.get("malformed")!.label },
      implementation: { type: "prompt", attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }] },
      input: createInputIdentity(atif), status: "succeeded",
      result: { state: "completed", observed: true, reason: "The cited call and validation issue establish the malformed invocation.",
        occurrences: [{ evidence: [{ role: "call", path: "$.steps[1].tool_calls[0]" },
          { role: "issue", path: "$.steps[1].tool_calls[0].extra.scope.input_validation.issues[0]" }] }] },
    }] }],
  });
}

it.skipIf(!process.env.TAXONOME_REPORT_BROWSER)("runs the same compiled Observable report in isolated, cancellable browser mounts", async () => {
  const report = await fixture();
  const bundle = await build({ entryPoints: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    bundle: true, platform: "browser", format: "esm", write: false });
  const html = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=2">
    <style>body{margin:0}#outside{color:rgb(1,2,3)}</style><p id="outside">Outside host</p>
    <div id="one"></div><div id="two"></div><script type="module">
    import {mountTaxonomeReport} from "/host.js";
    const report=await (await fetch("/report.json")).json();
    window.reportViews={};
    window.mountReport=async(id,theme,initialFinding)=>{
      window.reportViews[id]=await mountTaxonomeReport(document.getElementById(id),{report,theme,initialFinding});
    };
    window.abortReport=async()=>{
      const controller=new AbortController();
      const promise=mountTaxonomeReport(document.getElementById("one"),{report,signal:controller.signal});
      controller.abort();
      try{await promise;return "unexpected success"}catch(error){return error.name}
    };
    </script>`;
  const server = createServer((request, response) => {
    if (request.url === "/host.js") response.setHeader("Content-Type", "text/javascript").end(bundle.outputFiles[0]!.text);
    else if (request.url === "/report.json") response.setHeader("Content-Type", "application/json").end(JSON.stringify(report));
    else if (request.url === "/") response.setHeader("Content-Type", "text/html").end(html);
    else response.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing browser test address");
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin);
    await page.waitForFunction(() => typeof window.mountReport === "function");
    await page.evaluate(() => window.mountReport("one", "light", "evaluation-1"));
    await page.evaluate(() => window.mountReport("two", "dark"));
    const one = page.locator("#one");
    const two = page.locator("#two");
    await expect.poll(() => one.locator("#methodology").count()).toBe(1);
    expect(await one.locator(".finding-explanation").textContent()).toContain("cited call and validation issue");
    expect(await one.locator("h1").textContent()).toBe(report.title);
    expect(await one.locator("script").count()).toBe(0);
    expect(await page.locator("meta[name=viewport]").getAttribute("content")).toContain("initial-scale=2");
    expect(await page.locator("#outside").evaluate(element => getComputedStyle(element).color)).toBe("rgb(1, 2, 3)");
    expect(await one.evaluate(element => getComputedStyle(element).color)).not.toBe(
      await two.evaluate(element => getComputedStyle(element).color));
    const axisPaint = () => one.locator("svg .role-axis-label text").first()
      .evaluate(element => getComputedStyle(element).fill);
    const lightAxis = await axisPaint();

    // Theme and finding navigation reuse the mounted state instead of clearing the viewer's filters.
    await one.getByLabel("Behavior", { exact: true }).selectOption("malformed");
    await expect.poll(() => one.locator("#methodology").count()).toBe(1);
    await page.evaluate(() => window.reportViews.one!.setTheme("dark"));
    await expect.poll(() => one.locator("#methodology").count()).toBe(1);
    await expect.poll(axisPaint).not.toBe(lightAxis);
    expect(await one.getByLabel("Behavior", { exact: true }).inputValue()).toBe("malformed");
    await page.evaluate(() => window.reportViews.one!.navigateToFinding("evaluation-1"));
    await expect.poll(() => one.locator("#evaluation-1").count()).toBe(1);
    expect(await two.getByLabel("Behavior", { exact: true }).inputValue()).toBe("");

    // Portal chrome can constrain a report even while the document viewport stays wide.
    await one.evaluate(element => { element.style.width = "550px"; });
    await expect.poll(async () => {
      const index = await one.locator(".findings-index").boundingBox();
      const reader = await one.locator(".finding-reader").boundingBox();
      return !!index && !!reader && reader.y >= index.y + index.height && reader.width > 400;
    }).toBe(true);
    expect(await two.locator(".findings-workspace").evaluate(element =>
      getComputedStyle(element).gridTemplateColumns.split(" ").length)).toBe(2);
    await one.evaluate(element => { element.style.width = ""; });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // Unmounting one Runtime must neither affect another instance nor leak late aborted output.
    await page.evaluate(() => window.reportViews.one!.dispose());
    expect(await one.locator(".taxonome-report").count()).toBe(0);
    expect(await two.locator("#methodology").count()).toBe(1);
    expect(await page.evaluate("window.abortReport()")).toBe("AbortError");
    expect(await one.locator(".taxonome-report").count()).toBe(0);
    await page.evaluate(() => window.mountReport("one", "light"));
    expect(await one.locator("#methodology").count()).toBe(1);
    await page.evaluate(() => Object.values(window.reportViews).forEach(view => view.dispose()));
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 60_000);
