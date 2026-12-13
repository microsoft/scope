// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { buildInteractiveReport, createHandlerRegistry, createInputIdentity, ingestAtifJson, loadTaxonomy,
  type Assessment, type Evaluation } from "../../taxonomy-engine/src/index.js";
import type { TaxonomeReportView } from "./index.js";
import { generateInteractiveReport } from "../../taxonomy-engine/src/report-analysis.js";
import { synthesisFixture } from "../../taxonomy-engine/src/report-analysis.test-fixtures.js";
import type { ToolResult } from "../../taxonomy-engine/src/report-analysis-tools.js";

declare global {
  interface Window {
    reportViews: Record<string, TaxonomeReportView>;
    mountReport: (id: string, theme: "light" | "dark", initialFinding?: string) => Promise<void>;
    mountCompletionReport: () => Promise<void>;
    mountVersionedReport: () => Promise<void>;
    mountAnalysisReport: () => Promise<void>;
  }
}

/** One validated finding exercises the real trusted Markdown/runtime, without model calls. */
async function fixture(twoScenarios = false) {
  const root = new URL("../../taxonomy-engine/conformance/trajectory-taxonomy-format/valid/", import.meta.url);
  const taxonomy = await loadTaxonomy(fileURLToPath(new URL("taxonomy.yaml", root)), { handlers: createHandlerRegistry() });
  const atif = ingestAtifJson(await readFile(new URL("atif-v17.json", root), "utf8")).atif;
  const run = { id: "attempt", profile: { id: "baseline", label: "Baseline" }, scenario: { id: "scenario", label: "Scenario" } };
  const other = { ...run, id: "other", scenario: { id: "other-scenario", label: "Other scenario" } };
  const inputs = [atif, { ...atif, trajectory_id: "other-trajectory" }];
  const runs = twoScenarios ? [run, other] : [run];
  return buildInteractiveReport({
    title: "Trusted <script>not executable</script>", taxonomy, baselineProfileId: "baseline",
    profiles: [run.profile], members: runs.map((item, index) => ({ id: index ? "other" : "member", run: item,
      input: { atif: inputs[index], source: item.id } })),
    directions: { malformed: "lower" },
    results: runs.map((item, index) => ({ run: item, results: [{
      schema_version: "scope/taxonomy-evaluation/v1",
      taxonomy: { id: taxonomy.id, version: taxonomy.version, digest: taxonomy.digest },
      element: { id: "malformed", label: taxonomy.elementById.get("malformed")!.label },
      implementation: { type: "prompt", attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }] },
      input: createInputIdentity(inputs[index]), status: "succeeded",
      result: { state: "completed", observed: true, reason: "The cited call and validation issue establish the malformed invocation.",
        occurrences: [{ evidence: [{ role: "call", path: "$.steps[1].tool_calls[0]" },
          { role: "issue", path: "$.steps[1].tool_calls[0].extra.scope.input_validation.issues[0]" }] }] },
    }] })),
  });
}

/** Authored gate histories exercise the real comparison table, not a precomputed UI score. */
async function completionFixture(versioned = false) {
  const root = new URL("../../taxonomy-engine/conformance/trajectory-taxonomy-format/valid/", import.meta.url);
  const taxonomy = await loadTaxonomy(fileURLToPath(new URL("taxonomy.yaml", root)), { handlers: createHandlerRegistry() });
  const atif = ingestAtifJson(await readFile(new URL("atif-v17.json", root), "utf8")).atif;
  const runs = ["base", "fast", "failed", "instant"].map((id, index) => ({
    id, profile: versioned && (index === 0 || index === 3)
      ? { id: index === 0 ? "baseline" : "baseline@35", label: `Baseline @${index === 0 ? 34 : 35}` }
      : { id: index === 3 ? "instant" : index ? "variant" : "baseline",
        label: index === 3 ? "Instant" : index ? "Variant" : "Baseline" },
    scenario: { id: "scenario", label: "Scenario", task: "Resolve a recorded issue and open a pull request." },
  }));
  const histories = [
    [{ iteration: 1, passed: false }, { iteration: 2, passed: true }],
    [{ iteration: 1, passed: false }, { iteration: 2, passed: true }],
    [{ iteration: 1, passed: false }],
    [{ iteration: 1, passed: true }],
  ];
  // Coverage includes non-binary results, but excludes failed and absent evaluations.
  const evaluationBase = (runId: string, elementId: string) => ({
    schema_version: "scope/taxonomy-evaluation/v1" as const,
    taxonomy: { id: taxonomy.id, version: taxonomy.version, digest: taxonomy.digest },
    element: { id: elementId, label: taxonomy.elementById.get(elementId)!.label },
    implementation: { type: "prompt" as const, attempts: [{ attempt: 1, kind: "initial" as const, outcome: "succeeded" as const }] },
    input: createInputIdentity(atif, { runId }),
  });
  const assessed = (runId: string, elementId: string, result: Assessment): Evaluation =>
    ({ ...evaluationBase(runId, elementId), status: "succeeded", result });
  const report = buildInteractiveReport({
    title: "Synthetic completion fixture", taxonomy, baselineProfileId: "baseline",
    results: [
      { run: runs[1]!, results: [
        assessed("fast", "malformed", { state: "completed", observed: false }),
        assessed("fast", "content", { state: "indeterminate", reason: "Insufficient evidence" }),
      ] },
      { run: runs[2]!, results: [
        assessed("failed", "malformed", { state: "inapplicable", reason: "Not applicable" }),
        { ...evaluationBase("failed", "content"), status: "failed", error: { code: "execution_failed", message: "Fixture failure" } },
      ] },
    ],
    profiles: [runs[0]!.profile, runs[1]!.profile, runs[3]!.profile].map(profile => ({
      ...profile,
      ...(versioned ? {
        metadata: { name: profile.id.startsWith("baseline") ? "Baseline surface" : "Alternative surface",
          ...(profile.id.startsWith("baseline") ? {
            resources: [{ ref: `product@r${profile.id === "baseline" ? 34 : 35}`, params: { mode: "baseline" } }],
          } : {}),
        },
      } : {}),
    })),
    members: runs.map(run => ({ id: run.id, run, input: { atif, source: "fixture", context: { runId: run.id } } })),
    headlineMetric: { kind: "imported-gate", metric_key: "select" }, importedResultKind: "scope-attempts",
    importedRuns: runs.map((run, index) => ({
      id: run.id, profileId: run.profile.id, scenarioId: "scenario", status: index === 2 ? "failed" : "succeeded",
      source_metrics: { durationMs: (index + 1) * 1000, tokens: (index + 1) * 1000 },
      gates: { select: { status: index === 2 ? "fail" : "pass", source_verdicts: histories[index] } }, criteria: {},
    })),
  });
  return { ...report, provenance: { source_snapshot: { requests: runs.map((run, index) => ({
    request: { _id: `request-${run.id}`, maxIterations: 3 },
    attempts: [{ _id: run.id, status: "done", outcome: index === 2 ? "failed" : "succeeded",
      finishedAt: "2026-01-01T00:00:00Z", turns: histories[index]!.map(turn => ({ ...turn, gate: "select" })) }],
  })) } } };
}

it.skipIf(!process.env.TAXONOME_REPORT_BROWSER)("opens an exact saved finding across conflicting filters", async () => {
  // The host imports the public package under Vitest's "source" condition, not a mocked entry.
  expect(typeof (await import("taxonome-report")).mountTaxonomeReport).toBe("function");
  const report = await fixture(true);
  const compiled = await build({ entryPoints: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    format: "iife", globalName: "reportHost", bundle: true, platform: "browser", write: false });
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<div id="view"></div>');
    await page.addScriptTag({ content: compiled.outputFiles[0].text });
    await page.evaluate(async data => {
      const { mountTaxonomeReport } = Reflect.get(window, "reportHost") as typeof import("./index.js");
      window.reportViews = { one: await mountTaxonomeReport(document.getElementById("view")!, { report: data }) };
    }, report);
    const host = page.locator("#view");
    await host.getByLabel("Behavior", { exact: true }).selectOption("malformed");
    await host.getByLabel("Scenario", { exact: true }).selectOption("other-scenario");
    await host.locator("#evaluation-2").waitFor();
    await host.getByLabel("Search findings", { exact: true }).fill("no matching finding");
    await host.getByLabel("Finding verdict", { exact: true }).selectOption("Not observed");
    await page.evaluate(() => window.reportViews.one!.navigateToFinding("evaluation-1"));

    await host.locator("#evaluation-1").waitFor();
    expect(await host.getByLabel("Scenario", { exact: true }).inputValue()).toBe("scenario");
    expect(await host.getByLabel("Behavior", { exact: true }).inputValue()).toBe("malformed");
    expect(await host.locator('.finding-select[aria-pressed="true"]').getAttribute("data-evaluation-id")).toBe("evaluation-1");
    await page.evaluate(() => window.reportViews.one!.dispose());
  } finally { await browser.close(); }
});

it.skipIf(!process.env.TAXONOME_REPORT_BROWSER)("runs the same compiled Observable report in isolated, cancellable browser mounts", async () => {
  const report = await fixture();
  const completionReport = await completionFixture();
  const versionedReport = await completionFixture(true);
  const analysisReport = (await generateInteractiveReport(report, {
    openTransport: async () => ({
      close: async () => {}, complete: async () => { throw new Error("No assessment calls"); },
      analyze: async (_system, _user, tools) => {
        const result = await tools[2]!.handler({ jsonpath: "$.analysis_facts.facts[0]" }, {} as never);
        const response = JSON.parse(String(result)) as ToolResult;
        const fact = response.items[0]!.value as { id: string; surface_id: string };
        const synthesis = synthesisFixture(response, fact.surface_id, fact.id);
        const trajectory = JSON.parse(String(await tools[5]!.handler({
          member_ids: ["member"], jsonpath: "$.steps[1].tool_calls[0]",
        }, {} as never))) as ToolResult;
        const call = { ...trajectory.items[0]!.reference, receipt_id: trajectory.receipt_id };
        synthesis.insights[0]!.sources.push(call);
        synthesis.recommendations[0]!.sources = [call];
        synthesis.insights[0]!.explanation = 'Literal **Markdown** and ${fetch("untrusted")} stay inert data.';
        return { content: JSON.stringify(synthesis) };
      },
    }),
  })).report;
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
    window.mountCompletionReport=async()=>{
      const completion=await (await fetch("/completion.json")).json();
      window.reportViews.one=await mountTaxonomeReport(document.getElementById("one"),{report:completion});
    };
    window.mountVersionedReport=async()=>{
      const versioned=await (await fetch("/versioned.json")).json();
      window.reportViews.one=await mountTaxonomeReport(document.getElementById("one"),{report:versioned});
    };
    window.mountAnalysisReport=async()=>{
      const analysis=await (await fetch("/analysis.json")).json();
      window.reportViews.one=await mountTaxonomeReport(document.getElementById("one"),{report:analysis});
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
    else if (request.url === "/completion.json") response.setHeader("Content-Type", "application/json").end(JSON.stringify(completionReport));
    else if (request.url === "/versioned.json") response.setHeader("Content-Type", "application/json").end(JSON.stringify(versionedReport));
    else if (request.url === "/analysis.json") response.setHeader("Content-Type", "application/json").end(JSON.stringify(analysisReport));
    else if (request.url === "/") response.setHeader("Content-Type", "text/html").end(html);
    else response.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing browser test address");
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const media = process.env.TAXONOME_REPORT_MEDIA;
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 },
      ...(media ? { recordVideo: { dir: media, size: { width: 1440, height: 1000 } } } : {}) });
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
    expect(await one.locator(".experiment-task .task-description").textContent()).toBe("Scenario");
    expect(await one.locator("script").count()).toBe(0);
    if (media) {
      await page.screenshot({ path: join(media, "before.png") });
      await page.waitForTimeout(1200);
    }
    expect(await page.locator("meta[name=viewport]").getAttribute("content")).toContain("initial-scale=2");
    expect(await page.locator("#outside").evaluate(element => getComputedStyle(element).color)).toBe("rgb(1, 2, 3)");
    expect(await one.evaluate(element => getComputedStyle(element).color)).not.toBe(
      await two.evaluate(element => getComputedStyle(element).color));
    expect(await one.locator("#behavior > .chart-direction").innerText()).toContain("Lower is better");
    // Contrast against the page alone misses similar series: check perceptual separation too.
    const palettes: string[][] = [];
    for (const host of [one, two]) {
      const palette = await host.locator(".taxonome-report").evaluate(element => {
        const probe = document.createElement("span");
        element.append(probe);
        const resolve = (token: string) => {
          probe.style.color = `hsl(var(${token}))`;
          return getComputedStyle(probe).color;
        };
        const linearRgb = (color: string) => color.match(/[\d.]+/g)!.map(Number).map(value => value / 255)
          .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
        const luminance = (color: string) => {
          const channels = linearRgb(color);
          return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
        };
        // OKLab measures color differences more uniformly than RGB or hue angles.
        const oklab = (color: string) => {
          const [red, green, blue] = linearRgb(color);
          const l = Math.cbrt(0.4122214708 * red! + 0.5363325363 * green! + 0.0514459929 * blue!);
          const m = Math.cbrt(0.2119034982 * red! + 0.6806995451 * green! + 0.1073969566 * blue!);
          const s = Math.cbrt(0.0883024619 * red! + 0.2817188376 * green! + 0.6299787005 * blue!);
          return [
            0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
            1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
            0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
          ];
        };
        const background = luminance(resolve("--background"));
        const colors = Array.from({ length: 8 }, (_, index) => resolve(`--report-series-${index + 1}`));
        const contrasts = colors.map(color => {
          const foreground = luminance(color);
          return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
        });
        const leadingColors = colors.slice(0, 3).map(oklab);
        const separations = leadingColors.flatMap((left, index) => leadingColors.slice(index + 1).map(right =>
          Math.hypot(...left.map((value, channel) => value - right[channel]!))));
        const theme = getComputedStyle(element);
        const statuses = ["--status-success", "--status-danger"].map(token => {
          probe.style.color = theme.getPropertyValue(token);
          return getComputedStyle(probe).color;
        });
        probe.remove();
        return { colors, contrasts, separations, statuses };
      });
      expect(new Set(palette.colors).size).toBe(8);
      expect(palette.contrasts.every(contrast => contrast >= 3)).toBe(true);
      expect(palette.separations.every(distance => distance >= 0.2)).toBe(true);
      expect(palette.colors.every(color => !palette.statuses.includes(color))).toBe(true);
      palettes.push(palette.colors);
    }
    expect(palettes[0]!.every((color, index) => color !== palettes[1]![index])).toBe(true);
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
    expect(await two.locator(".group-overview > td").nth(3).innerText()).toBe("1/3");
    expect(await one.locator(".group-overview > td").nth(3).innerText()).toBe("1/1");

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

    // Both narrative sections reach the compiled host through report data, not a local Markdown patch.
    await page.evaluate(() => window.mountAnalysisReport());
    await page.setViewportSize({ width: 1440, height: 1000 });
    expect(await one.locator(".taxonome-report > div > section").evaluateAll(sections => sections.map(section => section.id)))
      .toEqual(["comparison", "analysis", "improvements", "metrics", "coverage", "behavior", "sources", "evidence", "methodology"]);
    expect(await one.locator("#analysis").innerText()).toContain("Chart filters do not recompute");
    expect(await one.locator(".analysis-insight").innerText()).toContain('Literal **Markdown** and ${fetch');
    expect(await one.locator(".analysis-insight script, .analysis-insight strong").count()).toBe(0);
    await one.locator("#analysis .analysis-citation summary").first().click();
    expect(await one.locator("#analysis .analysis-citation pre").first().innerText()).toContain('"surface_id"');
    if (media) {
      await one.locator("#analysis").scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(media, "after.png") });
      await page.waitForTimeout(1800);
      await one.locator("#improvements").scrollIntoViewIfNeeded();
      await page.waitForTimeout(1800);
    }
    await one.getByLabel("Behavior", { exact: true }).selectOption("malformed");
    expect(await one.locator(".analysis-insight").innerText()).toContain("Literal **Markdown**");
    await one.getByRole("button", { name: "Supporting insight: insight-friction" }).click();
    expect(await one.locator("#insight-friction").isVisible()).toBe(true);
    await one.locator("#analysis .analysis-citation").filter({ hasText: "trajectory / member" }).locator("summary").click();
    await one.locator("#analysis").getByRole("button", { name: "Inspect trajectory in evidence" }).click();
    await expect.poll(() => one.getByLabel("Evidence trajectory", { exact: true }).inputValue()).toBe("member");
    expect(await one.locator("#evidence .finding-attempt").innerText()).toContain("Attempt attempt");

    // The compiled host shows a signed, attempt-weighted score and keyboard-accessible formula.
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.evaluate(() => window.mountCompletionReport());
    // The opening table summarizes several dimensions, not just the selected outcome.
    expect(await one.locator("#comparison > h3").innerText()).toBe("Comparison at a glance");
    expect(await one.locator(".comparison-details .metric-identity").textContent()).toContain("select");
    // Hints distinguish outcome preference, conditional efficiency and purely descriptive counts.
    expect(await one.locator("#completion-by-turn > .chart-direction").innerText()).toContain("Higher and further left is better");
    expect(await one.locator("#completion-by-turn > .chart-direction").innerText()).toContain("same completed share in fewer turns");
    expect(await one.locator(".comparison-details > .chart-direction").textContent()).toContain("Higher is better");
    expect(await one.locator("#coverage > .chart-direction").innerText()).toContain("No preferred direction");
    expect(await one.locator("#context-balance > .chart-direction").innerText()).toContain("No preferred direction");
    expect(await one.locator('#behavior > .chart-direction').innerText()).toContain("No preferred direction");
    for (const dimension of ["turns", "steps"]) {
      const plot = one.locator(`#output-tokens-vs-${dimension}`);
      expect(await plot.locator(":scope > .chart-direction").count()).toBe(await plot.locator(":scope > .vega-chart").count());
    }
    expect(await one.locator(".overview-distributions > .distribution > .chart-direction").count()).toBe(3);
    expect(await one.locator('[data-metric="turns_to_first_pass"] > .chart-direction').innerText()).toContain("observed task completions only");
    expect(await one.locator('[data-metric="total_tokens"] > .chart-direction').innerText()).toContain("not a quality");
    // Descriptions, coverage tables and range controls must not separate hints from their diagrams.
    for (const selector of ["#completion-by-turn > .completion-plot", "#output-tokens-vs-turns > .vega-chart",
      "#output-tokens-vs-steps > .vega-chart", ".overview-distributions > .distribution > .vega-chart",
      "#context-balance > .table-scroll", "#behavior > .vega-chart"]) {
      for (const plot of await one.locator(selector).all()) {
        expect(await plot.evaluate(element => element.previousElementSibling?.classList.contains("chart-direction"))).toBe(true);
        const gap = await plot.evaluate(element => element.getBoundingClientRect().top -
          element.previousElementSibling!.getBoundingClientRect().bottom);
        expect(gap).toBeGreaterThanOrEqual(0);
        expect(gap).toBeLessThanOrEqual(8);
      }
    }
    // The overview owns each key visualization once; coverage sits immediately before behaviors.
    expect(await one.locator(".taxonome-report > div > section").evaluateAll(sections => sections.map(section => section.id)))
      .toEqual(["comparison", "metrics", "coverage", "behavior", "sources", "evidence", "methodology"]);
    expect(await one.locator(".section-nav a").allTextContents()).toEqual([
      "01 Overview", "02 Detailed metrics", "03 Coverage", "04 Behaviors", "05 Sources", "06 Evidence", "07 Methodology",
    ]);
    expect(await one.locator("#comparison > h2").innerText()).toBe("01 / Overview");
    expect(await one.locator("#comparison .overview-visuals > #completion-by-turn").count()).toBe(1);
    expect(await one.locator("#completion-by-turn").count()).toBe(1);
    const curveStyles = await one.locator(".completion-plot path.completion-series").evaluateAll(paths => paths.map(path =>
      ({ color: getComputedStyle(path).stroke, dash: path.getAttribute("stroke-dasharray") })));
    expect(curveStyles.every(style => !style.dash)).toBe(true);
    expect(new Set(curveStyles.map(style => style.color)).size).toBe(curveStyles.length);
    const overviewPlots = one.locator(".overview-distributions > .distribution");
    expect(await overviewPlots.evaluateAll(plots => plots.map(plot => (plot as HTMLElement).dataset.metric)))
      .toEqual(["turns_to_first_pass", "elapsed_seconds", "total_tokens"]);
    expect(await overviewPlots.locator(".distribution-details[open]").count()).toBe(0);
    expect(await overviewPlots.locator(".distribution-details table").count()).toBe(6);
    const plotBounds = () => overviewPlots.evaluateAll(plots => plots.map(plot => {
      const { x, y, width, height } = plot.getBoundingClientRect();
      return { x, y, width, height, svgWidth: plot.querySelector("svg")!.getBoundingClientRect().width };
    }));
    await expect.poll(async () => (await plotBounds()).every(plot => plot.svgWidth <= plot.width + 1)).toBe(true);
    const widePlots = await plotBounds();
    expect(widePlots.every(plot => plot.y === widePlots[0]!.y)).toBe(true);
    expect(widePlots[1]!.x).toBeGreaterThan(widePlots[0]!.x + widePlots[0]!.width);
    // A narrow embedded host stacks the charts and resizing back refits their actual Vega bounds.
    await one.evaluate(element => { element.style.width = "550px"; });
    const narrowPlots = await plotBounds();
    expect(narrowPlots.every(plot => plot.x === narrowPlots[0]!.x)).toBe(true);
    expect(narrowPlots[1]!.y).toBeGreaterThanOrEqual(narrowPlots[0]!.y + narrowPlots[0]!.height);
    await one.evaluate(element => { element.style.width = ""; });
    await expect.poll(async () => (await plotBounds()).every(plot => plot.svgWidth <= plot.width + 1)).toBe(true);
    // Every violin reuses the completion curve's categorical profile color, not Lift/Drag color semantics.
    const curveColor = await one.locator('.completion-series[data-profile-id="variant"]').evaluate(element => getComputedStyle(element).stroke);
    for (const plot of await overviewPlots.all()) {
      const points = plot.locator(".mark-symbol path");
      const colors = await points.evaluateAll(points => points.filter(point =>
        (point as SVGPathElement & { __data__: { datum: { profile_id: string } } }).__data__.datum.profile_id === "variant")
        .map(point => getComputedStyle(point).fill));
      expect(colors.length).toBeGreaterThan(0);
      expect(colors.every(color => color === curveColor)).toBe(true);
      expect(await plot.locator(".role-axis-label text").allTextContents()).toContain("Baselinen=1");
    }
    // Existing verdict filtering separates observed/negative, non-binary and failed findings.
    const verdictFilter = one.getByLabel("Finding verdict", { exact: true });
    for (const [verdict, count] of [["Observed", 0], ["Not observed", 1], ["indeterminate", 1],
      ["inapplicable", 1], ["Evaluation failed", 1]] as const) {
      await verdictFilter.selectOption(verdict);
      expect(await one.locator(".finding-select").count()).toBe(count);
    }
    await verdictFilter.selectOption("");
    expect(await one.locator(".finding-select").count()).toBe(4);
    // Every metric header explains its own denominator/units; profile identity stays plain.
    const columnHeaders = one.locator(".surface-comparison > table > thead th");
    expect(await columnHeaders.count()).toBe(7);
    expect(await columnHeaders.first().getByRole("button").count()).toBe(0);
    for (let index = 1; index < 7; index++) {
      const helpTrigger = columnHeaders.nth(index).getByRole("button");
      await helpTrigger.focus();
      const id = await helpTrigger.getAttribute("aria-describedby");
      const help = one.locator(`#${id}`);
      expect(await help.getAttribute("role")).toBe("tooltip");
      expect(await help.evaluate(element => element.matches(":popover-open"))).toBe(true);
      expect(await help.locator("p").count()).toBeGreaterThanOrEqual(2);
      expect(await one.locator(".report-tooltip:popover-open").count()).toBe(1);
      const bounds = await help.boundingBox();
      expect(bounds!.x).toBeGreaterThanOrEqual(12);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(1440 - 12);
      if (index === 2) {
        expect(await help.locator("math mfrac").count()).toBe(2);
        expect(await help.locator(".completion-share-formula").getAttribute("aria-label")).toContain("one divided by N g");
        expect(await help.locator("p math msub").count()).toBeGreaterThanOrEqual(4);
        expect(await help.textContent()).not.toMatch(/N_g|T_g,i|F_g\(k\)/);
        expect(await help.textContent()).toContain("is its number of original attempts");
      }
      if (index === 3) expect(await help.innerText()).toContain("trajectory × behavior pair");
      if (index === 4) expect(await help.innerText()).toContain("observed completions only");
      await page.keyboard.press("Escape");
      expect(await help.evaluate(element => element.matches(":popover-open"))).toBe(false);
    }
    // Hovering data cells must never open help or compete with table navigation.
    const variantCells = one.locator('.group-overview:has(.integrated-completion-lift[data-profile-id="variant"])')
      .locator(":scope > td");
    expect(await columnHeaders.nth(1).getAttribute("aria-label")).toBe("Outcome rate");
    expect(await variantCells.nth(1).innerText()).toBe("1/2 (50%)");
    expect(await columnHeaders.nth(3).getAttribute("aria-label")).toBe("Behavior assessments");
    expect(await variantCells.nth(3).innerText()).toBe("3/6");
    expect(await variantCells.locator("[role=tooltip], [popover], [title]").count()).toBe(0);
    for (let index = 1; index < 7; index++) {
      const cell = variantCells.nth(index);
      expect(await cell.getAttribute("aria-describedby")).toBeNull();
      expect(await cell.getAttribute("tabindex")).toBeNull();
      await cell.hover();
      expect(await one.locator(".report-tooltip:popover-open").count()).toBe(0);
    }
    await page.mouse.move(0, 0);
    // Expanded headers need fresh help nodes; constructing them must not move the overview's.
    await one.locator(".group-overview").first().getByRole("button", { name: /^Show variants/ }).click();
    const expandedHeader = one.locator(".surface-comparison > table > tbody > .group-variants").first()
      .locator(":scope > td > .table-scroll > table > thead");
    expect(await expandedHeader.locator(".column-help-trigger").count()).toBe(6);
    const expandedTrigger = expandedHeader.locator(".column-help-trigger").first();
    await expandedTrigger.focus();
    const expandedId = await expandedTrigger.getAttribute("aria-describedby");
    expect(await one.locator(`#${expandedId}`).evaluate(element => element.matches(":popover-open"))).toBe(true);
    expect(await columnHeaders.locator(".column-help-trigger").count()).toBe(6);
    expect(expandedId).not.toBe(await columnHeaders.nth(1).getByRole("button").getAttribute("aria-describedby"));
    await page.keyboard.press("Escape");
    const expandedOutcomeCell = expandedHeader.locator("..").locator(":scope > tbody > tr > td:nth-child(2)").first();
    expect(await expandedOutcomeCell.getAttribute("aria-describedby")).toBeNull();
    expect(await expandedOutcomeCell.locator("[role=tooltip]").count()).toBe(0);
    expect(await expandedHeader.locator("..").locator(":scope > tbody > tr > td:nth-child(4)").first().innerText()).toBe("0/3");
    const lift = one.locator('.group-overview .integrated-completion-lift[data-profile-id="variant"]');
    expect(await lift.getAttribute("data-horizon")).toBe("3");
    expect(Number(await lift.getAttribute("data-delta-pp"))).toBeCloseTo(-100 / 3);
    expect(await lift.innerText()).toMatch(/-33\.3 pp\s*· Drag/);
    expect(await lift.locator("small").first().innerText()).toBe("2/2 histories");
    expect(await lift.getByRole("button").count()).toBe(0);
    const trigger = columnHeaders.nth(2).getByRole("button");
    const tooltip = one.locator(`#${await trigger.getAttribute("aria-describedby")}`);
    await trigger.focus();
    expect(await tooltip.evaluate(element => element.matches(":popover-open"))).toBe(true);
    expect(await tooltip.locator("math").first().getAttribute("aria-label")).toContain("Integrated Completion Lift in percentage points");
    expect(await tooltip.locator("mfrac").count()).toBe(2);
    expect(await tooltip.locator("munderover").count()).toBe(2);
    expect(await tooltip.locator(".completion-share-formula").textContent()).toContain("𝟙[Tg,i≤k]");
    expect(await tooltip.textContent()).toContain("1 if that first pass is by budget k and 0 otherwise");
    expect(await tooltip.textContent()).toContain("Known noncompleters remain in");
    expect(await tooltip.locator("p math msub").count()).toBeGreaterThanOrEqual(4);
    expect(await tooltip.textContent()).not.toMatch(/N_g|T_g,i|F_g\(k\)/);
    expect(await tooltip.getAttribute("id")).toBe(await trigger.getAttribute("aria-describedby"));
    await page.keyboard.press("Escape");
    expect(await tooltip.evaluate(element => element.matches(":popover-open"))).toBe(false);
    await trigger.blur();
    await trigger.hover();
    expect(await tooltip.evaluate(element => element.matches(":popover-open"))).toBe(true);
    await tooltip.hover();
    expect(await tooltip.evaluate(element => element.matches(":popover-open"))).toBe(true);
    await page.mouse.move(0, 0);
    await expect.poll(() => tooltip.evaluate(element => element.matches(":popover-open"))).toBe(false);
    const explanation = one.locator(".completion-lift-help");
    await explanation.locator("summary").focus();
    await page.keyboard.press("Enter");
    expect(await explanation.getAttribute("open")).not.toBeNull();
    expect(await explanation.locator("mfrac").count()).toBe(2);
    expect(await explanation.innerText()).toContain("At B=1");
    expect(await explanation.innerText()).toContain("Integrated Completion Lift");
    expect(await explanation.locator("summary").innerText()).toBe("What is Multi-Turn lift?");
    expect(await one.getByRole("columnheader", { name: "Multi-Turn lift · 3 turns", exact: true }).count()).toBeGreaterThan(0);
    expect(await one.getByRole("columnheader", { name: "Lift / drag", exact: true }).count()).toBe(0);
    expect(await one.getByRole("columnheader", { name: "Turn distribution", exact: true }).count()).toBeGreaterThan(0);
    const turnCell = one.locator('.group-overview .inline-distribution[data-inline-metric="turns_to_first_pass"][data-profile-id="variant"]');
    expect(await turnCell.locator(".inline-metric-label").innerText()).toContain("2 turns");
    expect(await turnCell.locator(".inline-dot").count()).toBe(1);
    expect(await turnCell.locator("svg").getAttribute("aria-label")).toContain("Observed completions only");
    expect(await turnCell.locator(".measurement-coverage summary").getAttribute("aria-label")).toContain("1 not reached");
    // Opening the original coverage disclosure must not reopen an overlapping cell tooltip.
    await turnCell.locator(".measurement-coverage summary").focus();
    await page.keyboard.press("Enter");
    expect(await turnCell.locator(".measurement-coverage").getAttribute("open")).not.toBeNull();
    expect(await one.locator(".report-tooltip:popover-open").count()).toBe(0);
    await page.keyboard.press("Enter");
    expect(await turnCell.getAttribute("data-domain-min")).toBe("1");
    expect(await turnCell.getAttribute("data-domain-max")).toBe("2");
    const dragArrow = lift.locator(".compact-effect.drag .effect-indicator");
    expect(await dragArrow.innerText()).toBe("↓");
    expect(await dragArrow.getAttribute("aria-hidden")).toBe("true");
    const arrowColor = await dragArrow.evaluate(element => getComputedStyle(element).color);
    expect(arrowColor).not.toBe(await lift.evaluate(element => getComputedStyle(element).color));
    const positive = one.locator('.group-overview .integrated-completion-lift[data-profile-id="instant"]');
    expect(Number(await positive.getAttribute("data-delta-pp"))).toBeCloseTo(100 / 3);
    const liftArrow = positive.locator(".compact-effect.lift .effect-indicator");
    expect(await liftArrow.innerText()).toBe("↑");
    expect(await liftArrow.evaluate(element => getComputedStyle(element).color)).not.toBe(arrowColor);
    expect(await one.locator('.group-overview .integrated-completion-lift[data-profile-id="baseline"] .effect-indicator').count()).toBe(0);

    // Behavioral coverage follows the behavior filter, independently of task-outcome verdicts.
    await one.getByLabel("Behavior", { exact: true }).selectOption("malformed");
    expect(await variantCells.nth(3).innerText()).toBe("2/2");
    await one.getByLabel("Behavior", { exact: true }).selectOption("content");
    expect(await variantCells.nth(3).innerText()).toBe("1/2");
    await one.getByLabel("Behavior", { exact: true }).selectOption("owned");
    expect(await variantCells.nth(3).innerText()).toBe("0/2");
    await one.getByLabel("Behavior", { exact: true }).selectOption("");
    expect(await variantCells.nth(3).innerText()).toBe("3/6");
    expect(await variantCells.nth(1).innerText()).toBe("1/2 (50%)");

    // Hiding the baseline must not change its reference, score or the scenario horizon.
    await one.getByLabel("Profile", { exact: true }).selectOption("variant");
    await expect.poll(() => one.locator("#methodology").count()).toBe(1);
    expect(Number(await lift.getAttribute("data-delta-pp"))).toBeCloseTo(-100 / 3);
    expect(await lift.getAttribute("data-horizon")).toBe("3");
    await page.setViewportSize({ width: 390, height: 844 });
    await columnHeaders.nth(6).getByRole("button").focus();
    const mobileHelp = one.locator(".column-help-tooltip:popover-open");
    const mobileBounds = await mobileHelp.boundingBox();
    expect(mobileBounds!.x).toBeGreaterThanOrEqual(12);
    expect(mobileBounds!.x + mobileBounds!.width).toBeLessThanOrEqual(390 - 12);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // A pooled reference describes both historical revisions, not just its original pin.
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.evaluate(() => window.mountVersionedReport());
    const baselineHeader = one.locator(".baseline-box");
    expect(await baselineHeader.innerText()).toContain("2 attempts");
    expect(await baselineHeader.innerText()).toContain("Pooled across profile versions");
    expect(await baselineHeader.innerText()).not.toContain("@34");
    expect(await baselineHeader.locator("code").count()).toBe(0);
    const alternatives = one.locator(".alternative-surfaces");
    expect(await alternatives.innerText()).toContain("Compared with");
    expect(await alternatives.locator("li").count()).toBe(1);
    expect(await alternatives.innerText()).toContain("Alternative surface");
    expect(await alternatives.innerText()).not.toContain("baseline@35");
    expect(await one.locator(".comparison-scope > .experiment-task").count()).toBe(1);
    expect(await one.locator(".report-header > .experiment-task").count()).toBe(0);
    expect(await one.locator(".comparison-scope").evaluate(element => element.getBoundingClientRect().height)).toBeLessThan(200);
    // Display names are shared across diagrams; raw configuration and membership stay in details.
    const legend = await one.locator("#completion-by-turn .completion-legend").innerText();
    expect(legend).toContain("Baseline/reference · Baseline surface · n=2/2");
    expect(legend).toContain("Alternative surface · n=2/2");
    expect(legend).not.toMatch(/resources:|Product configuration unavailable|\b[PG]\d+\b/);
    expect(await one.locator(".group-overview .surface-label").allTextContents())
      .toEqual(["Baseline · Baseline surface", "Alternative surface"]);
    for (const plot of await one.locator(".overview-distributions > .distribution").all()) {
      const labels = await plot.locator(".role-axis-label text").allTextContents();
      expect(labels.map(label => label.replaceAll(/\s/g, ""))).toContain("Baselinesurfacen=2");
    }
    expect(await one.locator("#context-balance thead > tr > th details > summary").allTextContents())
      .toEqual(["Baseline · Baseline surface", "Alternative surface"]);
    const referenceBefore = await baselineHeader.innerText();
    const alternativeId = await alternatives.locator("li").getAttribute("data-profile-id");
    await one.getByLabel("Profile", { exact: true }).selectOption(alternativeId!);
    expect(await baselineHeader.innerText()).toBe(referenceBefore);
    expect(await alternatives.locator("li").count()).toBe(1);
    await baselineHeader.getByRole("link", { name: "View contributing versions" }).click();
    await one.locator("#baseline-sources > summary").click();
    expect(await one.locator("#baseline-sources tbody tr").count()).toBe(2);
    expect(await one.locator("#baseline-sources").innerText()).toContain("Baseline @34");
    expect(await one.locator("#baseline-sources").innerText()).toContain("Baseline @35");
    // Exact-version inspection restores the explicit reference without pooling another revision.
    await one.getByLabel("Aggregate versions", { exact: true }).uncheck();
    expect(await baselineHeader.innerText()).toContain("Baseline · Baseline surface");
    expect(await baselineHeader.innerText()).toContain("1 attempt");
    expect(await baselineHeader.locator("code").count()).toBe(0);
    expect(await one.locator("#completion-by-turn .completion-legend").innerText()).toContain("Baseline @34");
    expect(await one.locator(".experiment-task").innerText()).toContain("Resolve a recorded issue and open a pull request.");
    expect(await one.locator(".experiment-task").innerText()).not.toContain("scenario");
    await page.evaluate(() => window.reportViews.one!.dispose());
    expect(errors).toEqual([]);
    await page.context().close();
  } finally {
    await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 60_000);
