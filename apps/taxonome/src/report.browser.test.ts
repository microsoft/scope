// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { aggregateAttemptTokenUsage, buildInteractiveReport, createHandlerRegistry, createInputIdentity, ingestAtifJson, loadTaxonomy, type InteractiveReport, type ReportMember } from "taxonomy-engine";
import { aggregateReportProfiles } from "./report-aggregation.js";
import { compactMetric } from "./report-format.js";
import { distributionDomain } from "./report-comparison.js";
import { summarizeRunMetric } from "taxonomy-engine/interactive-report-metrics";

/** Explicit real-data acceptance check; ordinary unit tests do not need a browser build. */
it.skipIf(!process.env.TAXONOME_REPORT_SITE)("serves the real SPFx site below a non-root base with charts, filters and readable evidence, without external assets", async () => {
  const root = resolve(process.env.TAXONOME_REPORT_SITE!);
  const mime: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://localhost");
    const path = resolve(root, url.pathname.replace(/^\/spfx\//, "") || "index.html");
    if (!url.pathname.startsWith("/spfx/") || !path.startsWith(root + sep)) {
      response.writeHead(404).end();
      return;
    }
    try {
      response.setHeader("Content-Type", mime[extname(path)] ?? "application/octet-stream");
      response.end(await readFile(path));
    } catch { response.writeHead(404).end(); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test HTTP address");
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        document.documentElement.dataset.storageWrites = String(Number(document.documentElement.dataset.storageWrites ?? 0) + 1);
        original.call(this, key, value);
      };
    });
    const external: string[] = [];
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => {
      if (new URL(route.request().url()).origin !== origin) {
        external.push(route.request().url());
        return route.abort();
      }
      return route.continue();
    });
    // Compare actual HTML/SVG styles with the same stylesheet consumed by Portal.
    const scopeTheme = await readFile(fileURLToPath(new URL("../../portal/src/styles/scope-theme.css", import.meta.url)), "utf8");
    const reference = await browser.newPage();
    await reference.setContent("<body><a>Action</a><code>Source</code><span>Metadata</span><b>Lift</b><i>Drag</i></body>");
    await reference.addStyleTag({ content: `${scopeTheme}
      body { background: hsl(var(--background)); color: hsl(var(--foreground)); font-family: var(--font-sans); }
      a { color: hsl(var(--primary)); } code { font-family: var(--font-mono); }
      span { color: hsl(var(--muted-foreground)); }
      b { color: var(--status-success); } i { color: var(--status-danger); }` });
    for (const theme of ["light", "dark"]) {
      await reference.evaluate(theme => document.documentElement.classList.toggle("dark", theme === "dark"), theme);
      const expected = await reference.evaluate(() => ({
        background: getComputedStyle(document.body).backgroundColor, foreground: getComputedStyle(document.body).color,
        font: getComputedStyle(document.body).fontFamily, mono: getComputedStyle(document.querySelector("code")!).fontFamily,
        action: getComputedStyle(document.querySelector("a")!).color, secondary: getComputedStyle(document.querySelector("span")!).color,
      }));
      await page.goto(`${origin}/spfx/?clawpilotTheme=${theme}`);
      await page.waitForSelector("#methodology");
      const actual = await page.evaluate(() => ({
        background: getComputedStyle(document.body).backgroundColor, foreground: getComputedStyle(document.body).color,
        font: getComputedStyle(document.body).fontFamily, mono: getComputedStyle(document.querySelector("code")!).fontFamily,
        action: getComputedStyle(document.querySelector("#methodology a[download]")!).color,
        secondary: getComputedStyle(document.querySelector(".distribution .role-axis-label text")!).fill,
      }));
      expect(actual).toEqual(expected);
      expect(await page.locator(".distribution .mark-symbol path").count()).toBe(70);
      expect(await page.locator("#completion-by-turn").innerText()).toContain("0/50 attempts have known histories; 50 unknown");
      expect(await page.locator("#completion-by-turn").innerText()).toContain("curve unavailable");
      expect(await page.locator("#completion-by-turn svg").count()).toBe(0);
      expect(await page.locator("#output-tokens-vs-steps").innerText()).toContain("0/50 selected attempts have complete paired data");
      expect(await page.locator("#output-tokens-vs-steps").innerText()).toContain("Output tokens vs steps unavailable");
      for (const stylesheet of await page.locator('link[rel="stylesheet"]').evaluateAll(links =>
        links.map(link => (link as HTMLLinkElement).href))) {
        const response = await page.request.get(stylesheet);
        expect(response.status()).toBe(200);
        expect(await response.text()).not.toContain("--cp-");
      }
    }
    await reference.close();
    await page.goto(`${origin}/spfx/`);
    await page.waitForSelector("#methodology");
    expect(await page.locator("html").getAttribute("lang")).toBe("en");
    expect(await page.locator('meta[name="viewport"]').getAttribute("content")).not.toContain("maximum-scale");
    expect(await page.locator(".comparison-details .vega-chart svg").count()).toBe(1);
    expect(await page.locator(".group-overview").count()).toBe(10);
    expect(await page.locator(".surface-comparison").evaluate(element => element.scrollHeight <= element.clientHeight + 1)).toBe(true);
    expect(await page.locator(".profile-card").count()).toBe(0);
    expect(await page.getByLabel("Headline metric", { exact: true }).count()).toBe(0);
    expect(await page.locator(".comparison-summary-title").innerText()).toBe("Comparison at a glance");
    expect(await page.locator(".metric-identity").textContent()).toContain("Upgrade success");
    expect(await page.locator(".metric-identity").textContent()).toContain("Upgraded to SPFx v1.22.0");
    expect(await page.locator(".comparison-details").getAttribute("open")).toBeNull();
    expect(await page.getByLabel("Comparison measurement", { exact: true }).locator("option").count()).toBe(2);
    expect(await page.locator(".measurement-availability summary").textContent()).toBe("Unavailable measurements (39)");
    expect(await page.locator(".group-overview").first().innerText()).toContain("255 s");
    expect(await page.locator(".group-overview").first().innerText()).toContain("941K");
    expect(await page.locator('.group-overview [data-inline-metric="total_tokens"] .inline-metric-label').first().innerText()).not.toContain("n=");
    expect(await page.locator('.group-overview .inline-distribution[data-inline-metric="total_tokens"] svg').first()
      .getAttribute("aria-label")).toContain("median 940665");

    // Native mini plots use the same full-range domain and retained statistics in every row.
    const packaged: InteractiveReport = JSON.parse(await readFile(join(root, "source/report.json"), "utf8"));
    for (const metric of ["coding_seconds", "total_tokens"]) {
      const plots = page.locator(`.group-overview .inline-distribution[data-inline-metric="${metric}"]`);
      const summaries = packaged.run_metrics.summaries.filter(item => item.metric_id === metric);
      const measured = summaries.filter(item => item.n > 0);
      const low = Math.min(...measured.map(item => item.min!));
      const high = Math.max(...measured.map(item => item.max!));
      expect(await plots.count()).toBe(10);
      expect(await plots.evaluateAll(nodes => [...new Set(nodes.map(node =>
        `${(node as HTMLElement).dataset.domainMin}/${(node as HTMLElement).dataset.domainMax}`))])).toEqual([`${low}/${high}`]);
      for (const plot of await plots.all()) {
        const profileId = await plot.getAttribute("data-profile-id");
        const values = summaries.find(item => item.profile_id === profileId)!;
        if (!values.n) {
          expect(await plot.locator("svg").count()).toBe(0);
          expect(await plot.innerText()).toContain(`— (n=0/${values.population})`);
          continue;
        }
        expect(await plot.locator("svg").getAttribute("aria-label")).toContain(`n=${values.n}/${values.population}. Minimum`);
        expect(await plot.locator(".inline-median").getAttribute("x1")).toBe(String(6 + (values.median! - low) / (high - low) * 132));
        expect(Number(await plot.locator(".inline-box").getAttribute("width"))).toBeCloseTo((values.q3! - values.q1!) / (high - low) * 132);
        expect(await plot.locator(".inline-tail").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-sample-id"))))
          .toEqual(values.outlier_sample_ids);
      }
    }

    // Opaque legacy strings remain exact inventories; no manual classification is needed.
    const storageBefore = await page.locator("html").getAttribute("data-storage-writes");
    expect(await page.locator(".surface-grouping").count()).toBe(0);
    await page.getByRole("button", { name: /Show variants/ }).first().click();
    const firstVariant = page.locator(".group-variants").first();
    await firstVariant.getByText("Model, harness & instructions", { exact: true }).click();
    expect(await firstVariant.locator("pre").first().innerText()).toContain('"harness"');
    expect(await firstVariant.locator("pre").first().innerText()).toContain('"model"');
    expect(await page.locator(".distribution .mark-symbol path").count()).toBe(70);
    expect(await page.locator("html").getAttribute("data-storage-writes")).toBe(storageBefore);
    const downloadedHash = await page.evaluate(async () => {
      const link = document.querySelector<HTMLAnchorElement>("#methodology a[download]")!;
      const text = await (await fetch(link.href)).text();
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
      return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("");
    });
    expect(downloadedHash).toBe(createHash("sha256").update(await readFile(join(root, "source/report.json"))).digest("hex"));
    await page.reload();
    await page.waitForSelector("#methodology");
    expect(await page.locator(".group-overview").count()).toBe(10);
    expect(await page.locator(".surface-grouping").count()).toBe(0);

    // Final-outcome lift is not substituted for unavailable multi-turn histories.
    const badges = page.locator(".group-overview .integrated-completion-lift .effect-delta");
    expect(await badges.count()).toBe(10);
    expect((await badges.allTextContents()).every(text => text === "Not comparable")).toBe(true);
    expect(await page.locator(".surface-comparison .effect-indicator").count()).toBe(0);
    expect(await page.getByRole("columnheader", { name: "Lift / drag", exact: true }).count()).toBe(0);
    await page.setViewportSize({ width: 390, height: 844 });
    const compact = page.locator(".surface-comparison");
    await compact.focus();
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => compact.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
    await compact.evaluate(element => { element.scrollLeft = element.scrollWidth; });
    expect(await compact.locator(".group-overview").first().locator("td").last().evaluate(cell => {
      const bounds = cell.getBoundingClientRect();
      const region = cell.closest(".surface-comparison")!.getBoundingClientRect();
      return bounds.left >= region.left && bounds.right <= region.right + 1;
    })).toBe(true);
    expect(await page.locator("#comparison .table-scroll-hint").innerText()).toContain("Left/Right arrow keys");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator(".comparison-details > summary").click();
    await page.getByLabel("Comparison measurement", { exact: true }).selectOption(JSON.stringify(["imported-gate", "select"]));
    await page.waitForSelector("#methodology");
    expect(await page.locator(".comparison-summary-title").innerText()).toBe("Comparison at a glance");
    expect(await page.locator(".metric-identity").innerText()).toContain("Exact metric identity: select");
    await page.getByLabel("Comparison measurement", { exact: true }).selectOption(JSON.stringify(["imported-criterion", "Upgraded to SPFx v1.22.0"]));
    await page.waitForSelector("#methodology");
    expect(await page.locator("#comparison").innerText()).toContain("-20.0 pp");
    const labels = await page.locator(".comparison-details .role-axis-label text").allTextContents();
    expect(labels).toContain("No extensions");
    expect(await page.locator("#coverage .role-axis-label text").allTextContents()).toContain("Done");
    const annotations = await page.locator(".comparison-details .mark-text text").allTextContents();
    expect(annotations.some(text => text.includes("Lift"))).toBe(true);
    expect(annotations.some(text => text.includes("Drag"))).toBe(true);
    expect(annotations.some(text => text.includes("No change"))).toBe(true);
    const fills = await page.locator(".comparison-details .mark-rect path").evaluateAll(paths =>
      paths.map(path => path.getAttribute("fill")));
    expect(new Set(fills).size).toBe(3);
    const clipped = await page.locator(".comparison-details .mark-text text").evaluateAll(labels =>
      labels.filter(label => {
        const bounds = label.getBoundingClientRect();
        const svg = label.closest("svg")!.getBoundingClientRect();
        return bounds.left < svg.left || bounds.right > svg.right;
      }).map(label => label.textContent));
    expect(clipped).toEqual([]);
    // Narrow views pan the complete chart rather than clipping its verdict text.
    await page.setViewportSize({ width: 390, height: 844 });
    const chartRegion = page.locator(".comparison-details .vega-chart");
    await chartRegion.evaluate(element => { element.scrollLeft = element.scrollWidth; });
    const annotation = await page.locator(".comparison-details .mark-text text").filter({ hasText: "+80.0 pp · Lift" }).first().boundingBox();
    const region = await chartRegion.boundingBox();
    expect(annotation!.x).toBeGreaterThanOrEqual(region!.x);
    expect(annotation!.x + annotation!.width).toBeLessThanOrEqual(region!.x + region!.width);
    await chartRegion.evaluate(element => { element.scrollLeft = 0; });
    await page.setViewportSize({ width: 1280, height: 720 });
    expect(await page.locator("#coverage").innerText()).toContain("300 taxonomy evaluation slots are missing");
    expect(await page.locator("#coverage svg").count()).toBe(1);
    expect(await page.locator("#behavior").innerText()).toContain("No comparable measurements");
    expect(await page.locator("#sources").innerText()).toContain("No comparable measurements");
    expect(await page.locator(".distribution svg").count()).toBe(2);
    const seconds = page.locator('[data-metric="coding_seconds"]');
    const tokens = page.locator('[data-metric="total_tokens"]');
    expect(await seconds.locator(".mark-symbol path").count()).toBe(20);
    expect(await tokens.locator(".mark-symbol path").count()).toBe(50);
    expect(await seconds.textContent()).toContain("(n=0)");
    expect(await seconds.innerText()).toContain("255 s");
    expect(await tokens.innerText()).toContain("941K");
    const values = await page.locator(".distribution .mark-symbol path").evaluateAll(paths => paths.map(path =>
      (path as SVGPathElement & { __data__: { datum: { value: number } } }).__data__.datum.value));
    expect(values).toEqual(expect.arrayContaining([668, 752, 4175020]));
    for (const [metric, block] of [["coding_seconds", seconds], ["total_tokens", tokens]] as const) {
      const selected = packaged.run_metrics.samples.filter(sample => sample.metric_id === metric && sample.state === "available");
      const expected = distributionDomain(Math.min(...selected.map(sample => sample.value!)), Math.max(...selected.map(sample => sample.value!)));
      expect(JSON.parse((await block.locator(".vega-chart").getAttribute("data-value-domain"))!)).toEqual(expected);
    }

    // Measure the rendered closed polygons, not merely the presence of Vega area nodes.
    const geometry = await page.locator(".distribution .mark-area path").evaluateAll(paths => paths.map(path => {
      const points = [...path.getAttribute("d")!.matchAll(/[ML](-?[\d.]+),(-?[\d.]+)/g)]
        .map(match => [Number(match[1]), Number(match[2])]);
      const center = (Math.min(...points.map(point => point[0])) + Math.max(...points.map(point => point[0]))) / 2;
      const area = Math.abs(points.reduce((sum, point, index) => {
        const next = points[(index + 1) % points.length];
        return sum + point[0] * next[1] - next[0] * point[1];
      }, 0)) / 2;
      const symmetric = points.every((point, index) => {
        const opposite = points[points.length - 1 - index];
        return Math.abs((point[0] + opposite[0]) / 2 - center) < 0.01 && Math.abs(point[1] - opposite[1]) < 0.01;
      });
      return { area, symmetric };
    }));
    expect(geometry).toHaveLength(14);
    expect(geometry.every(shape => shape.area > 1 && shape.symmetric)).toBe(true);

    // Full names must retain variant suffixes, without six empty duration columns.
    const profileLabels = await tokens.locator(".role-axis-label text").evaluateAll(labels =>
      labels.filter(label => label.querySelector("tspan")).map(label =>
        [...label.querySelectorAll("tspan")].map(line => line.textContent).join(" ")));
    expect(profileLabels).toHaveLength(10);
    expect(profileLabels).toContain("CLI for M365 (emulated report, summary first) n=5");
    expect(profileLabels).toContain("CLI for M365 (emulated report, PS language) n=5");
    expect(profileLabels).toContain("CLI for M365 (JSONL report) n=5");
    expect(await seconds.locator(".role-axis-label text").evaluateAll(labels =>
      labels.filter(label => label.querySelector("tspan")).length)).toBe(4);
    await seconds.locator(".distribution-details > summary").click();
    expect(await seconds.innerText()).toContain("6 of 10 profiles have no recorded duration measurements");
    expect(await seconds.locator("table").first().locator("tbody tr").count()).toBe(10);
    expect((await seconds.locator(".role-axis-label text").allTextContents()).some(label => /e\+\d/.test(label))).toBe(false);
    // Actual SVG bounds prove labels neither collide with samples nor clip at edges.
    const labelGeometry = () => page.locator(".distribution svg").evaluateAll(charts => charts.map(svg => {
      const bounds = svg.getBoundingClientRect();
      const medians = [...svg.querySelectorAll(".median_labels text")].map(label => label.getBoundingClientRect());
      const points = [...svg.querySelectorAll(".mark-symbol path")].map(point => point.getBoundingClientRect());
      const names = [...svg.querySelectorAll(".role-axis-label text")].filter(label => label.querySelector("tspan"))
        .map(label => label.getBoundingClientRect());
      return {
        mediansAbove: medians.every(label => points.every(point => label.bottom < point.top)),
        contained: [...medians, ...names].every(label => label.left >= bounds.left && label.right <= bounds.right &&
          label.top >= bounds.top && label.bottom <= bounds.bottom),
        separated: names.every((label, index) => !index || label.left > names[index - 1].right),
      };
    }));
    expect((await labelGeometry()).every(result => result.mediansAbove && result.contained && result.separated)).toBe(true);

    // Zoom changes only the visible axis window, not any sample, density or summary.
    const statistics = await seconds.locator("table").first().innerText();
    const runPointY = () => seconds.locator(".mark-symbol path").evaluateAll(paths =>
      paths.filter(path => (path as SVGPathElement & { __data__: { datum: { value: number } } }).__data__.datum.value === 255)
        .map(path => path.getBoundingClientRect().y - path.closest("svg")!.getBoundingClientRect().y)[0]);
    const fullY = await runPointY();
    const range = page.getByLabel("Coding duration view", { exact: true });
    expect(await range.inputValue()).toBe("full");
    await range.focus();
    await range.selectOption("central");
    await expect.poll(() => seconds.locator(".range-status").innerText()).toContain("2 of 20 recorded samples are outside");
    expect(Math.abs(await runPointY() - fullY)).toBeGreaterThan(50);
    expect(await seconds.locator(".median_labels text").count()).toBe(4);
    expect((await labelGeometry()).every(result => result.contained && result.separated)).toBe(true);
    expect(await seconds.locator(".mark-symbol path").count()).toBe(20);
    expect(await seconds.locator("table").first().innerText()).toBe(statistics);
    expect(await range.evaluate(input => input === document.activeElement)).toBe(true);
    await range.selectOption("full");
    await expect.poll(() => seconds.locator(".range-status").innerText()).toContain("all 20 recorded samples");
    expect(await runPointY()).toBeCloseTo(fullY, 2);
    await page.setViewportSize({ width: 390, height: 844 });
    const tokenRegion = tokens.locator(".vega-chart");
    // Let Vega's responsive layout settle before testing keyboard scrolling.
    await expect.poll(() => tokenRegion.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
    await tokenRegion.focus();
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => tokenRegion.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
    await tokenRegion.evaluate(element => { element.scrollLeft = element.scrollWidth; });
    expect(await tokens.locator(".role-axis-label text").evaluateAll(labels => {
      const last = labels.filter(label => label.querySelector("tspan")).at(-1)!;
      const bounds = last.getBoundingClientRect();
      const region = last.closest(".vega-chart")!.getBoundingClientRect();
      return bounds.left >= region.left && bounds.right <= region.right;
    })).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1280, height: 720 });

    // Clicking an actual run dot selects its original trajectory, not a surrogate.
    const firstDot = seconds.locator(".mark-symbol path").first();
    const selectedRun = await firstDot.evaluate(path =>
      (path as SVGPathElement & { __data__: { datum: { run_id: string } } }).__data__.datum.run_id);
    await firstDot.click();
    await page.waitForSelector("#methodology");
    expect(await page.locator("#evidence .finding-attempt").innerText()).toContain(selectedRun);
    expect(await page.locator(".distribution .mark-symbol path").count()).toBe(10);
    await page.getByLabel("Profile", { exact: true }).selectOption("");
    await page.waitForSelector("#methodology");
    await page.getByLabel("Profile", { exact: true }).selectOption("6a16eaf2e315e6ee91a2051b");
    await page.waitForSelector("#methodology");
    const filteredTokens = page.locator('.group-overview .inline-distribution[data-inline-metric="total_tokens"]');
    const filteredSummary = packaged.run_metrics.summaries.find(item => item.profile_id === "6a16eaf2e315e6ee91a2051b" && item.metric_id === "total_tokens")!;
    expect(await filteredTokens.getAttribute("data-domain-min")).toBe(String(filteredSummary.min));
    expect(await filteredTokens.getAttribute("data-domain-max")).toBe(String(filteredSummary.max));
    expect(await page.locator('.group-overview .inline-distribution[data-inline-metric="coding_seconds"] svg').count()).toBe(0);
    expect(await seconds.locator("svg").count()).toBe(0);
    expect(await seconds.innerText()).toContain("No recorded duration measurements");
    expect(await tokens.locator(".mark-symbol path").count()).toBe(5);
    expect(await tokens.innerText()).toContain("3.35M");
    expect(await tokens.locator('[aria-label="3,349,464 tokens"]').count()).toBeGreaterThan(0);
    await page.getByLabel("Profile", { exact: true }).selectOption("");
    await page.waitForSelector("#methodology");

    // A real chart mark selects a cohort, while native selects provide keyboard parity.
    await page.locator(".comparison-details svg .mark-rect path").first().click();
    await expect.poll(() => page.locator(".group-overview").count()).toBe(1);
    expect(await page.locator("#coverage").innerText()).toContain("5 / 50 packaged trajectories");
    await page.getByLabel("Profile", { exact: true }).selectOption("69eb344eb8c034dc13bf4b13");
    await expect.poll(() => page.locator("#comparison").innerText()).toContain("+20.0 pp");
    await page.getByLabel("Behavior", { exact: true }).selectOption({ index: 1 });
    await expect.poll(() => page.locator("#coverage").innerText()).toContain("5 taxonomy evaluation slots are missing");
    const evidence = page.getByLabel("Evidence trajectory");
    expect(await evidence.locator("option").count()).toBe(6);
    await evidence.selectOption({ index: 5 });
    await page.locator("#evidence").getByText(/^Full trajectory context ·/).click();
    expect(await page.locator("#evidence").innerText()).toContain("Step 1");
    expect(await page.locator("#evidence").innerText()).toContain("Imported legacy criteria and gates");
    expect(await page.locator("#evidence pre").first().getAttribute("tabindex")).toBe("0");
    await evidence.focus();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Tab");
    expect(await page.locator("#evidence table caption").count()).toBeGreaterThan(0);

    // Native table regions contain their own scroll instead of widening the viewport.
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await page.locator(".filters label").count()).toBe(3);
    expect(external).toEqual([]);
    expect(errors).toEqual([]);
    const response = await page.request.get(`${origin}/spfx/source/report.json`);
    expect(response.ok()).toBe(true);
    const data: { members: unknown[]; evaluations: unknown[] } = await response.json();
    expect(data.members).toHaveLength(50);
    expect(data.evaluations).toHaveLength(0);

    // A separate reviewed conformance fixture exercises positive taxonomy charts;
    // these authored test assessments are never inserted into the SPFx dataset.
    const fixtures = fileURLToPath(new URL("../../../packages/taxonomy-engine/conformance/trajectory-taxonomy-format/valid/", import.meta.url));
    const taxonomy = await loadTaxonomy(join(fixtures, "taxonomy.yaml"), { handlers: createHandlerRegistry() });
    const raw = await readFile(join(fixtures, "atif-v17.json"), "utf8");
    const members: ReportMember[] = ["base", "variant", "variant-alt", "other"].map((id, index) => {
      const atif = ingestAtifJson(raw.replace("conformance-v17", `fixture-${index}`)).atif;
      const calls = atif.steps.filter(step => step.source === "agent").length;
      // Reviewed synthetic counters exercise the full import/render path, not real SPFx data.
      const measured = { ...atif, steps: atif.steps.map((step, position) => ({ ...step,
        timestamp: new Date(Date.UTC(2026, 0, 1, index, 0, position)).toISOString(),
        ...(step.source === "agent" ? { metrics: { prompt_tokens: 10, completion_tokens: 1, cached_tokens: 5 } } : {}) })),
        final_metrics: { total_prompt_tokens: calls * 10, total_completion_tokens: calls, total_cached_tokens: calls * 5 } };
      return { id, run: { id, scenario: { id: index === 3 ? "other" : "s", label: index === 3 ? "Other scenario" : "Fixture" },
        profile: { id: index === 3 ? "variant" : id, label: index === 3 ? "variant" : id } },
        input: { atif: measured, source: id } };
    });
    const report = buildInteractiveReport({
      title: '<img src="https://invalid/" onerror="window.injected=true"> ${window.injected=true}',
      taxonomy, members, profiles: [
        { id: "base", label: "Base", metadata: { extensions: [] } },
        ...["variant", "variant-alt"].map((id, index) => ({ id, label: id, metadata: { version: {
          ref: `${id}@1`, workerType: `harness-${index}`, model: `model-${index}`,
          instructions: `instructions ${index}`, mcpServers: ["fixture-server"],
        } } })),
      ],
      baselineProfileId: "base", directions: { malformed: "lower" },
      headlineMetric: { kind: "taxonomy", metric_key: "malformed" },
      importedResultKind: "scope-attempts",
      importedRuns: members.map((member, index) => ({
        id: member.run.id, scenarioId: member.run.scenario.id, profileId: member.run.profile.id,
        status: "Done", gates: {}, criteria: {},
        source_metrics: { durationMs: (index + 1) * 1000,
          token_usage: aggregateAttemptTokenUsage([member], "session-local/prompt-includes-cached") },
      })),
      results: members.map((member, index) => {
        if (member.input.kind === "invalid") throw new Error("Invalid conformance fixture");
        return { run: member.run, results: [{
          schema_version: "scope/taxonomy-evaluation/v1",
          taxonomy: { id: taxonomy.id, version: taxonomy.version, digest: taxonomy.digest },
          element: { id: "malformed", label: taxonomy.elementById.get("malformed")!.label },
          input: createInputIdentity(member.input.atif),
          implementation: { type: "prompt", attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }] },
          status: "succeeded",
          result: index ? { state: "completed", observed: false } : {
            state: "completed", observed: true,
            reason: "The cited call and its recorded validation issue establish malformed invocation in this trajectory.\n\n- <script>inert evaluator text</script>",
            occurrences: [{ evidence: [
              { role: "call", path: "$.steps[1].tool_calls[0]" },
              { role: "issue", path: "$.steps[1].tool_calls[0].extra.scope.input_validation.issues[0]" },
            ] }],
          },
        }] };
      }),
    });
    const imports = await readdir(join(root, "_import"));
    const ui = imports.find(name => /^report-ui\..*\.js$/.test(name))!;
    const vega = imports.find(name => /^vega\..*\.js$/.test(name))!;
    await page.evaluate(report => {
      const surface = document.createElement("main");
      surface.id = "fixture";
      document.body.replaceChildren(surface);
      const data = document.createElement("script");
      data.id = "fixture-data";
      data.type = "application/json";
      data.textContent = JSON.stringify(report);
      document.body.append(data);
    }, report);
    // Keep browser-native module imports outside Vite's test-module transform.
    await page.addScriptTag({ type: "module", content: `
      import { renderReport } from ${JSON.stringify(`/spfx/_import/${ui}`)};
      import * as runtime from ${JSON.stringify(`/spfx/_import/${vega}`)};
      await renderReport(document.querySelector("#fixture"),
        JSON.parse(document.querySelector("#fixture-data").textContent), runtime);
    ` });
    await page.waitForSelector("#methodology");
    const chooseFixtureScenario = async () => {
      await page.getByLabel("Scenario", { exact: true }).selectOption("s");
      await page.waitForSelector("#methodology");
    };
    const scenarioPicker = page.getByLabel("Scenario", { exact: true });
    const findings = page.locator("#evidence .finding-select");
    expect(await scenarioPicker.locator("option:checked").innerText()).toBe("All scenarios");
    expect(await findings.count()).toBe(4);
    await scenarioPicker.selectOption("other");
    await expect.poll(() => findings.count()).toBe(1);
    await scenarioPicker.selectOption({ label: "All scenarios" });
    await expect.poll(() => findings.count()).toBe(4);
    await chooseFixtureScenario();
    expect(await page.locator("h1").innerText()).toContain('<img src="https://invalid/"');
    expect(await page.locator("img").count()).toBe(0);
    expect(await page.evaluate(() => "injected" in window)).toBe(false);
    expect(await page.locator("#behavior svg").count()).toBe(1);
    expect(await page.locator("#sources svg").count()).toBe(1);
    expect(await page.locator(".distribution .mark-symbol path").count()).toBe(6);
    expect(await page.locator('[data-metric="total_tokens"] .mark-symbol path').count()).toBe(3);
    const baselineTokens = report.run_metrics.samples.find(sample => sample.metric_id === "total_tokens" && sample.run_id === "base")!.value!;
    expect(await page.locator(".group-overview").first().innerText()).toContain(compactMetric(baselineTokens));
    expect(await page.locator('.group-overview [data-inline-metric="total_tokens"] .inline-metric-label').first().innerText()).not.toContain("n=");
    expect(await page.locator(".distribution .mark-area path").count()).toBe(0);
    expect(await page.locator(".distribution-grid").allTextContents()).toEqual(expect.arrayContaining([expect.stringContaining("constant; small n")]));
    expect(await page.locator("#comparison").getByRole("columnheader", { name: "Elapsed distribution (s)", exact: true }).count()).toBeGreaterThan(0);
    expect(await page.locator('[data-metric="elapsed_seconds"]').textContent()).toContain("attempt.durationMs");
    expect(await page.locator("#evidence").innerText()).toContain("Imported attempt criteria and gates");
    expect(await page.locator(".group-overview").count()).toBe(2);
    const automatic = page.locator(".surface-comparison > table > tbody").filter({ hasText: "mcp_servers: fixture-server" });
    expect(await automatic.locator(".group-overview").innerText()).toContain("2 separate variants");
    expect(await automatic.locator(".group-overview").innerText()).toContain("Not pooled");
    await automatic.getByRole("button", { name: /Show variants/ }).click();
    expect(await automatic.innerText()).toContain("Not comparable");
    expect(await automatic.locator(".group-variants table tbody tr").count()).toBe(2);
    expect(await automatic.locator('.group-variants .inline-distribution[data-inline-metric="elapsed_seconds"] .inline-dot')
      .evaluateAll(nodes => nodes.map(node => Number(node.getAttribute("cx"))))).toEqual([72, 138]);
    expect(await automatic.locator(".group-variants .inline-box").count()).toBe(0);
    expect(await automatic.locator(".effect-indicator").count()).toBe(0);
    expect(await page.locator(".comparison-details").textContent()).toContain("-100.0 pp");
    for (const row of await automatic.locator(".group-variants table tbody tr").all()) {
      expect(await row.locator(":scope > td").nth(1).innerText()).toBe("0/1 (0%)");
    }
    await automatic.getByText("Model, harness & instructions", { exact: true }).first().click();
    expect(await automatic.locator(".variant-context pre").first().innerText()).toContain('"model": "model-0"');
    expect(await automatic.locator(".variant-context pre").first().innerText()).toContain('"instructions": "instructions 0"');
    expect(await page.locator("#evidence .evaluation").count()).toBe(1);
    expect(await page.locator("#evidence .finding-explanation").innerText())
      .toBe("The cited call and its recorded validation issue establish malformed invocation in this trajectory.\n\n- <script>inert evaluator text</script>");
    expect(await page.locator("#evidence .finding-explanation script").count()).toBe(0);
    await page.locator("#evidence .evaluation").getByText("Citation and nearby trajectory context", { exact: true }).first().click();
    expect(await page.locator("#evidence .evaluation").innerText()).toContain("call · $.steps[1].tool_calls[0]");
    expect(await page.locator("#evidence").innerText()).toContain("Tool: account/query");
    expect(await page.locator("#evidence .finding-state").first().innerText()).toContain("Observed");
    expect((await page.locator("#evidence details > summary").allTextContents()).join(" "))
      .not.toContain("Complete validated evaluation");
    const citedStep = page.locator("#evidence .evaluation").first().getByRole("button", { name: /^Step 2 ·/ }).first();
    await citedStep.click();
    expect(await page.locator("#evidence .trajectory-step").nth(1).getAttribute("open")).not.toBeNull();
    await expect.poll(() => page.locator("#evidence .trajectory-step").nth(1).innerText()).toContain("Tool: account/query");
    // Verdict/search selection never rewrites legacy assessments or creates explanations.
    await page.getByLabel("Finding verdict", { exact: true }).selectOption("Not observed");
    expect(await page.locator("#evidence .evaluation").count()).toBe(1);
    expect(await page.locator("#evidence .finding-explanation").innerText()).toContain("Explanation not recorded");
    await page.getByLabel("Search findings", { exact: true }).fill("no matching finding");
    expect(await page.locator("#evidence .finding-select").count()).toBe(0);
    await page.getByLabel("Search findings", { exact: true }).fill("");
    await page.getByLabel("Finding verdict", { exact: true }).selectOption("");
    await page.locator("#sources svg .mark-rect path").first().click();
    await expect.poll(() => page.getByLabel("Profile", { exact: true }).inputValue()).toBe("base");
    expect(await page.getByLabel("Behavior", { exact: true }).inputValue()).toBe("malformed");
    await page.waitForSelector("#methodology");
    expect(await page.getByLabel("Evidence trajectory").locator("option").count()).toBe(2);
    await page.getByLabel("Profile", { exact: true }).selectOption("");
    await page.getByLabel("Scenario", { exact: true }).selectOption("other");
    await page.waitForSelector("#methodology");
    expect(await page.locator("#comparison").innerText()).toContain("Not comparable");
    expect(await page.locator("#comparison .effect-indicator").count()).toBe(0);
    expect(await page.locator(".comparison-details .vega-chart svg").count()).toBe(0);
    expect(await page.getByLabel("Evidence trajectory").locator("option").count()).toBe(2);
    expect(external).toEqual([]);
    expect(errors).toEqual([]);

    // Report-only simulator grouping retains exact measurements and evidence across off/on/off.
    const simulatorProfiles = structuredClone(report.profiles);
    for (const [index, profile] of simulatorProfiles.entries()) {
      if (profile.id === "base") continue;
      profile.metadata = { version: {
        model: `model-${index}`, instructions: `instructions ${index}`,
        mcpServers: ["fixture-server"], resources: [
          { ref: `github-simulator@r${index}`, params: { START_MCP: "true" } },
        ],
      } };
    }
    // Three genuine per-profile samples exercise densities and distinct revision series.
    const simulatorMembers = members.flatMap(member => {
      if (member.input.kind === "invalid") throw new Error("Invalid simulator fixture input");
      const input = member.input;
      return [0, 1, 2].map(index => ({
        id: `${member.id}-${index}`, run: { ...member.run, id: `${member.run.id}-${index}` },
        input: { atif: { ...input.atif, session_id: `${input.atif.session_id}-${index}` }, source: `${member.id}-${index}` },
      }));
    });
    const positive = report.evaluations.find(record => record.evaluation.result?.state === "completed" &&
      record.evaluation.result.observed)!.evaluation;
    const simulatorReport = buildInteractiveReport({
      title: "Simulator revision fixture", taxonomy, members: simulatorMembers, profiles: simulatorProfiles,
      baselineProfileId: "base", directions: { malformed: "lower" },
      headlineMetric: { kind: "taxonomy", metric_key: "malformed" }, importedResultKind: "scope-attempts",
      importedRuns: simulatorMembers.map((member, index) => ({
        id: member.run.id, scenarioId: member.run.scenario.id, profileId: member.run.profile.id, status: "Done",
        gates: { select: { status: index % 2 ? "pass" : "fail" } },
        criteria: { Criterion: { result: index % 2 ? "pass" : "fail" } },
        source_metrics: { durationMs: (index + 1) ** 2 * 1000, tokens: (index + 1) ** 2 * 100 },
      })),
      results: simulatorMembers.map(member => ({ run: member.run, results: [{
        ...positive, input: createInputIdentity(member.input.atif),
      }] })),
    });
    await page.evaluate(report => {
      const shell = document.createElement("main");
      shell.id = "observablehq-center";
      const surface = document.createElement("div");
      surface.id = "simulator-fixture";
      shell.append(surface);
      document.body.replaceChildren(shell);
      const data = document.createElement("script");
      data.id = "simulator-fixture-data";
      data.type = "application/json";
      data.textContent = JSON.stringify(report);
      document.body.append(data);
    }, simulatorReport);
    await page.addScriptTag({ type: "module", content: `
      import { renderReport } from ${JSON.stringify(`/spfx/_import/${ui}`)};
      import * as runtime from ${JSON.stringify(`/spfx/_import/${vega}`)};
      await renderReport(document.querySelector("#simulator-fixture"),
        JSON.parse(document.querySelector("#simulator-fixture-data").textContent), runtime);
    ` });
    await page.waitForSelector("#methodology");
    await chooseFixtureScenario();
    const toggle = page.getByRole("checkbox", { name: "Aggregate versions", exact: true });
    const variantMeasurements = () => page.locator(".group-variants > td > .table-scroll > table > tbody > tr").evaluateAll(rows =>
      rows.map(row => ({
        profile: row.querySelector<HTMLElement>("[data-profile-id]")!.dataset.profileId,
        values: [...row.querySelectorAll("td")].slice(1, -1).map(cell => cell.textContent),
        plots: [...row.querySelectorAll(".inline-distribution")].map(plot => plot.outerHTML),
      })).sort((a, b) => a.profile!.localeCompare(b.profile!)));
    const reportHash = () => page.locator("#methodology a[download]").evaluate(async link => {
      const bytes = await (await fetch((link as HTMLAnchorElement).href)).arrayBuffer();
      return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
        .map(value => value.toString(16).padStart(2, "0")).join("");
    });
    expect(await toggle.isChecked()).toBe(true);
    expect(await page.locator(".group-overview").count()).toBe(2);
    await toggle.uncheck();
    await page.waitForSelector("#methodology");
    const beforeMeasurements = await variantMeasurements();
    const beforeHash = await reportHash();
    const statisticRows = () => page.locator('.distribution-grid > article:not([data-metric="turns_to_first_pass"]) > .distribution-details > .table-scroll tr[data-profile-id]')
      .evaluateAll(rows => rows.map(row => ({
        profile: (row as HTMLElement).dataset.profileId,
        metric: row.closest<HTMLElement>("[data-metric]")!.dataset.metric,
        values: [...row.querySelectorAll("td")].slice(1).map(cell => cell.textContent),
      })).sort((a, b) => `${a.metric}/${a.profile}`.localeCompare(`${b.metric}/${b.profile}`)));
    const samplePoints = () => page.locator(".distribution .mark-symbol path").evaluateAll(points => points.map(point => {
      const item = (point as SVGPathElement & { __data__: { datum: { id: string; profile_id: string; value: number } } }).__data__.datum;
      return { id: item.id, profile: item.profile_id, value: item.value };
    }).sort((a, b) => a.id.localeCompare(b.id)));
    const axisDomains = () => page.locator(".distribution .vega-chart").evaluateAll(charts => charts.map(chart => ({
      metric: chart.closest<HTMLElement>("[data-metric]")!.dataset.metric,
      domain: (chart as HTMLElement).dataset.valueDomain,
    })));
    const comparisonRows = () => page.locator("#behavior tr[data-profile-id]").evaluateAll(rows => rows.map(row => ({
      profile: (row as HTMLElement).dataset.profileId,
      values: [...row.querySelectorAll("td")].slice(1).map(cell => cell.textContent),
    })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
    const sourceReferences = () => page.locator("#sources tr[data-profile-id]").evaluateAll(rows => rows.map(row => ({
      profile: (row as HTMLElement).dataset.profileId,
      values: [...row.querySelectorAll("td")].slice(1).map(cell => cell.textContent),
    })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
    const beforeStatistics = await statisticRows();
    const beforeSamples = await samplePoints();
    const beforeDomains = await axisDomains();
    const beforeComparisons = await comparisonRows();
    const beforeSources = await sourceReferences();
    const picker = page.getByLabel("Evidence trajectory", { exact: true });
    await picker.selectOption("variant-alt-1");
    const selectedMember = await picker.inputValue();
    const pooled = aggregateReportProfiles(simulatorReport, true);
    const pooledId = pooled.projection.identity("variant").group.id;
    const pooledSamples = beforeSamples.map(sample => ({ ...sample,
      profile: pooled.projection.identity(sample.profile).group.id }));
    for (const theme of ["light", "dark"]) {
      await page.evaluate(theme => document.documentElement.classList.toggle("dark", theme === "dark"), theme);
      expect(await page.locator(".group-overview").count()).toBe(3);
      await toggle.check();
      await page.waitForSelector("#methodology");
      expect(await page.locator(".group-overview").count()).toBe(2);
      expect(await reportHash()).toBe(beforeHash);
      expect(await page.locator(".distribution .mark-symbol path").count()).toBe(18);
      expect(await samplePoints()).toEqual(pooledSamples);
      const pooledStatistics = await statisticRows();
      expect(pooledStatistics).toHaveLength(pooled.report.run_metrics.summaries.filter(item => item.scenario_id === "s").length);
      for (const row of pooledStatistics) {
        const expected = pooled.report.run_metrics.summaries.find(item => item.profile_id === row.profile &&
          item.metric_id === row.metric && item.scenario_id === "s")!;
        expect(row.values[0]).toBe(`${expected.n} / ${expected.population}`);
        expect(row.values.slice(3, 8)).toEqual([expected.min, expected.q1, expected.median, expected.q3, expected.max]
          .map(value => value === undefined ? "—" : compactMetric(value)));
      }
      expect([...new Set((await comparisonRows()).map(row => row.profile))]).toEqual([
        pooled.report.baseline_profile_id, pooledId,
      ]);
      expect([...new Set((await sourceReferences()).map(row => row.profile))]).toEqual([
        pooled.report.baseline_profile_id, pooledId,
      ]);
      expect(await page.locator(".comparison-population").innerText()).toContain("Product surfaces pooled across models/harnesses");
      expect(await page.locator(".distribution svg").count()).toBe(2);
      expect(await page.locator(".distribution .mark-area path").count()).toBe(4);
      expect(await page.locator(".distribution .vega-chart").evaluateAll(charts => charts.every(chart => {
        const ids: string[] = JSON.parse((chart as HTMLElement).dataset.profileIds!);
        return Number(chart.querySelector("svg")!.getAttribute("width")) <= Math.max(640, chart.clientWidth, ids.length * 150 + 100) + 1;
      }))).toBe(true);
      for (const domain of await axisDomains()) {
        expect(domain.domain).toBe(beforeDomains.find(item => item.metric === domain.metric)!.domain);
      }
      expect(await page.locator("#coverage").innerText()).toContain("2 pooled groups from 3 original profile revisions");
      expect(await page.getByLabel("Profile", { exact: true }).locator("option").count()).toBe(3);
      expect(await picker.locator("optgroup").count()).toBe(2);
      expect(await picker.locator("option").count()).toBe(10);
      expect(await picker.inputValue()).toBe(selectedMember);
      expect(await page.locator(".evidence-profile").innerText()).toContain("github-simulator@r2");
      expect(await page.locator(".evidence-profile").getAttribute("data-profile-id")).toBe("variant-alt");
      expect((await page.locator(".group-overview").allTextContents()).join(" ")).not.toContain("Not pooled · expand");
      const overviewPlots = page.locator('.group-overview .inline-distribution:not([data-inline-metric="turns_to_first_pass"])');
      expect(await overviewPlots.count()).toBe(4);
      for (const plot of await overviewPlots.all()) {
        const id = await plot.getAttribute("data-profile-id");
        const metric = await plot.getAttribute("data-inline-metric");
        const expected = pooled.report.run_metrics.summaries.find(item => item.profile_id === id &&
          item.metric_id === metric && item.scenario_id === "s")!;
        expect(await plot.locator(".inline-metric-label").innerText()).toContain(compactMetric(expected.median!));
        expect(await plot.locator(".measurement-coverage").count()).toBe(expected.n < expected.population ? 1 : 0);
        expect(await plot.locator("svg").getAttribute("aria-label")).toContain(`median ${expected.median}`);
        expect(await plot.locator("svg").isVisible()).toBe(true);
      }
      const simulatorGroup = page.locator(".surface-comparison > table > tbody").filter({ hasText: "resources: github-simulator" });
      const expandGroup = simulatorGroup.getByRole("button", { name: /Show variants/ });
      if (await expandGroup.getAttribute("aria-expanded") !== "true") await expandGroup.click();
      await simulatorGroup.locator(".original-versions > summary").click();
      expect(await simulatorGroup.locator(".original-versions").innerText()).toContain("github-simulator@r1");
      expect(await simulatorGroup.locator(".original-versions").innerText()).toContain("github-simulator@r2");
      expect(await simulatorGroup.locator(".original-versions tbody tr").count()).toBe(2);
      const tokenRange = page.getByLabel("Total tokens view", { exact: true });
      await tokenRange.selectOption("central");
      await expect.poll(() => page.locator('[data-metric="total_tokens"] .range-status').innerText()).toContain("Central range:");
      expect(new Set((await axisDomains()).filter(item => item.metric === "total_tokens").map(item => item.domain)).size).toBe(1);
      expect(await statisticRows()).toEqual(pooledStatistics);
      expect(await samplePoints()).toEqual(pooledSamples);
      await tokenRange.selectOption("full");
      await expect.poll(() => page.locator('[data-metric="total_tokens"] .range-status').innerText()).toContain("Full range:");
      await page.locator("#sources .mark-rect path").last().click();
      await expect.poll(() => page.getByLabel("Profile", { exact: true }).inputValue()).toBe(pooledId);
      await page.waitForSelector("#methodology");
      expect(await page.getByLabel("Behavior", { exact: true }).inputValue()).toBe("malformed");
      expect(await picker.inputValue()).toBe(selectedMember);
      await page.getByLabel("Profile", { exact: true }).selectOption("");
      await page.getByLabel("Behavior", { exact: true }).selectOption("");
      await page.waitForSelector("#methodology");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator(".surface-comparison").focus();
      await page.keyboard.press("ArrowRight");
      await expect.poll(() => page.locator(".surface-comparison").evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
      expect(await page.locator(".surface-comparison").evaluate(element => element.clientWidth <= innerWidth)).toBe(true);
      expect(await toggle.evaluate(element => element.getBoundingClientRect().right <= innerWidth)).toBe(true);
      // Two pooled configurations fit a 390px viewport. Exercise panning below the compact plot's 300px minimum.
      await page.setViewportSize({ width: 280, height: 844 });
      await expect.poll(() => page.locator(".distribution .vega-chart").first().evaluate(element =>
        element.scrollWidth > element.clientWidth)).toBe(true);
      await page.locator(".distribution .vega-chart").first().focus();
      await page.keyboard.press("ArrowRight");
      await expect.poll(() => page.locator(".distribution .vega-chart").first().evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByLabel("Profile", { exact: true }).selectOption(pooledId);
      await page.waitForSelector("#methodology");
      expect(await picker.inputValue()).toBe(selectedMember);
      expect(await picker.locator("option").count()).toBe(7);
      expect(await page.locator(".distribution .mark-symbol path").count()).toBe(12);
      expect((await samplePoints()).every(item => item.profile === pooledId)).toBe(true);
      expect(await page.locator('.group-overview .inline-distribution:not([data-inline-metric="turns_to_first_pass"])').count()).toBe(2);
      await page.getByLabel("Behavior", { exact: true }).selectOption("malformed");
      await page.waitForSelector("#methodology");
      expect([...new Set((await comparisonRows()).map(item => item.profile))]).toEqual([pooledId]);
      await page.getByLabel("Behavior", { exact: true }).selectOption("");
      await page.getByLabel("Profile", { exact: true }).selectOption("");
      await page.waitForSelector("#methodology");
      await page.getByLabel("Scenario", { exact: true }).selectOption("other");
      await page.waitForSelector("#methodology");
      expect(await picker.locator("option").count()).toBe(4);
      expect(await picker.locator("optgroup").count()).toBe(1);
      expect((await samplePoints()).every(item => item.profile === pooledId)).toBe(true);
      await page.getByLabel("Scenario", { exact: true }).selectOption("s");
      await page.waitForSelector("#methodology");
      await picker.selectOption(selectedMember);
      await page.setViewportSize({ width: 1280, height: 720 });
      await toggle.uncheck();
      await page.waitForSelector("#methodology");
      expect(await page.locator(".group-overview").count()).toBe(3);
      expect(await variantMeasurements()).toEqual(beforeMeasurements);
      expect(await reportHash()).toBe(beforeHash);
      expect(await samplePoints()).toEqual(beforeSamples);
      expect(await statisticRows()).toEqual(beforeStatistics);
      expect(await axisDomains()).toEqual(beforeDomains);
      expect(await comparisonRows()).toEqual(beforeComparisons);
      expect(await sourceReferences()).toEqual(beforeSources);
      expect(await page.locator(".distribution-grid .profile-facet").count()).toBe(0);
      expect(await page.locator(".distribution svg").count()).toBe(2);
      expect(await page.getByLabel("Profile", { exact: true }).locator("optgroup").count()).toBe(0);
      expect(await picker.inputValue()).toBe(selectedMember);
    }
    // A genuine partial-record presentation keeps one explanation, keyboard-accessible.
    const partialReport = structuredClone(simulatorReport);
    const partial = partialReport.run_metrics.samples.find(sample => sample.metric_id === "total_tokens" &&
      sample.scenario_id === "s" && sample.profile_id === "base")!;
    partial.state = "partial";
    partial.reason = "Only one of two selected sessions captured";
    const summary = partialReport.run_metrics.summaries.find(item => item.metric_id === "total_tokens" &&
      item.scenario_id === "s" && item.profile_id === "base")!;
    const valid = partialReport.run_metrics.samples.filter(sample => sample.metric_id === "total_tokens" &&
      sample.scenario_id === "s" && sample.profile_id === "base" && sample.state === "available");
    Object.assign(summary, summarizeRunMetric(valid.map(sample => sample.value!)), {
      partial: 1, valid_sample_ids: valid.map(sample => sample.id), outlier_sample_ids: [],
    });
    await page.evaluate(report => {
      document.querySelector("#simulator-fixture-data")!.textContent = JSON.stringify(report);
    }, partialReport);
    await page.addScriptTag({ type: "module", content: `
      import { renderReport } from ${JSON.stringify(`/spfx/_import/${ui}`)};
      import * as runtime from ${JSON.stringify(`/spfx/_import/${vega}`)};
      document.querySelector("#simulator-fixture").replaceChildren();
      await renderReport(document.querySelector("#simulator-fixture"),
        JSON.parse(document.querySelector("#simulator-fixture-data").textContent), runtime);
    ` });
    await page.waitForSelector("#methodology");
    await chooseFixtureScenario();
    await page.getByRole("checkbox", { name: "Aggregate versions", exact: true }).uncheck();
    await page.waitForSelector("#methodology");
    const incomplete = page.locator('.group-overview .inline-distribution[data-profile-id="base"][data-inline-metric="total_tokens"]');
    expect(await incomplete.innerText()).toContain("(n=2/3)");
    expect(await incomplete.locator(":scope > small").count()).toBe(0);
    const explanation = incomplete.locator(".measurement-coverage summary");
    expect(await explanation.getAttribute("aria-label")).toContain("1 partial");
    expect(await explanation.getAttribute("aria-label")).toContain("not a success rate");
    await explanation.focus();
    await page.keyboard.press("Enter");
    expect(await incomplete.locator(".coverage-explanation").isVisible()).toBe(true);

    // Completion turns use overall gate histories at attempt grain, with censoring kept outside the violin.
    const turnsMembers = [...simulatorMembers, { ...simulatorMembers[0]!, id: "other-member",
      input: { ...simulatorMembers[0]!.input, source: "other-turns-source",
        atif: { ...simulatorMembers[0]!.input.atif, session_id: "other-turns-session" } },
      run: { ...simulatorMembers[0]!.run, id: "other-attempt", scenario: { id: "other-scenario", label: "Other scenario" } } }];
    const turnsReport = buildInteractiveReport({
      title: "Completion iterations", taxonomy, members: turnsMembers, profiles: simulatorProfiles, baselineProfileId: "base",
      headlineMetric: { kind: "imported-gate", metric_key: "select" }, importedResultKind: "scope-attempts",
      importedRuns: turnsMembers.map((member, index) => {
        const last = member.run.id === "variant-alt-2";
        const length = last || member.run.scenario.id === "other-scenario" ? 2 : member.run.profile.id === "base" ? 1 : index % 3 + 1;
        return { id: member.run.id, profileId: member.run.profile.id, scenarioId: member.run.scenario.id, status: "Done",
          gates: { select: { status: last ? "fail" : "pass", source_verdicts: Array.from({ length },
            (_, turn) => ({ iteration: turn + 1, passed: !last && turn + 1 === length })) } }, criteria: {} };
      }),
      results: turnsMembers.map(member => ({ run: member.run, results: [{ ...positive, input: createInputIdentity(member.input.atif) }] })),
    });
    await page.evaluate(report => {
      document.querySelector("#simulator-fixture-data")!.textContent = JSON.stringify(report);
    }, turnsReport);
    await page.addScriptTag({ type: "module", content: `
      import { renderReport } from ${JSON.stringify(`/spfx/_import/${ui}`)};
      import * as runtime from ${JSON.stringify(`/spfx/_import/${vega}`)};
      document.querySelector("#simulator-fixture").replaceChildren();
      await renderReport(document.querySelector("#simulator-fixture"),
        JSON.parse(document.querySelector("#simulator-fixture-data").textContent), runtime);
    ` });
    await page.waitForSelector("#methodology");
    const turnsBlock = page.locator('[data-metric="turns_to_first_pass"]');
    await chooseFixtureScenario();
    const completionCurve = page.locator("#completion-by-turn");
    const completionPoints = () => completionCurve.locator(".completion-point").evaluateAll(points => points.map(point => {
      const { profileId, turn, completed, denominator } = (point as SVGElement).dataset;
      return { profileId, turn: Number(turn), completed: Number(completed), denominator: Number(denominator) };
    }));
    expect(await completionCurve.getAttribute("data-horizon")).toBe("2");
    expect(await completionCurve.innerText()).toContain("9/9 attempts have known histories; 0 unknown");
    await completionCurve.locator(".completion-curve-details > summary").click();
    expect(await completionCurve.innerText()).toContain("limited by a nonterminal or unconfirmed no-pass history");
    const initialCompletion = await completionPoints();
    expect(initialCompletion.map(point => [point.completed, point.denominator])).toEqual([[3, 3], [3, 3], [2, 6], [4, 6]]);
    expect(await completionCurve.locator(".completion-turn-tick").allTextContents()).toEqual(["1", "2"]);
    const curveStyles = () => completionCurve.locator("path.completion-series").evaluateAll(paths => paths.map(path => ({
      family: (path as SVGElement).dataset.productFamily, color: getComputedStyle(path).stroke,
      dash: path.getAttribute("stroke-dasharray"),
    })));
    const originalStyles = await curveStyles();
    expect(new Set(originalStyles.map(style => style.color)).size).toBe(2);
    await completionCurve.locator(".completion-point").first().focus();
    expect(await completionCurve.locator(".completion-point").first().getAttribute("aria-label")).toContain("turn 1: 3/3 (100%)");
    expect(await turnsBlock.locator(".mark-symbol path").count()).toBe(8);
    await turnsBlock.locator(".distribution-details > summary").click();
    expect(await turnsBlock.innerText()).toContain("8 observed completions / 9 selected attempts; 1 not reached");
    expect(await turnsBlock.locator(".vega-chart").getAttribute("data-profile-ids")).toBe('["version-group-1","version-group-2"]');
    expect(await turnsBlock.innerText()).toContain("constant; small n");
    const turnPoints = () => turnsBlock.locator(".mark-symbol path").evaluateAll(points => points.map(point =>
      (point as SVGPathElement & { __data__: { datum: { id: string; value: number } } }).__data__.datum)
      .map(({ id, value }) => ({ id, value })).sort((a, b) => a.id.localeCompare(b.id)));
    const beforeTurns = await turnPoints();
    const turnTicks = await turnsBlock.locator(".role-axis").first().locator(".role-axis-label text").allTextContents();
    expect(turnTicks.length).toBeGreaterThan(0);
    expect(turnTicks.every(label => /^\d+$/.test(label))).toBe(true);
    await page.getByRole("checkbox", { name: "Aggregate versions", exact: true }).uncheck();
    await page.waitForSelector("#methodology");
    expect(await turnPoints()).toEqual(beforeTurns);
    expect((await completionPoints()).map(point => point.denominator)).toEqual([3, 3, 3, 3, 3, 3]);
    // Disaggregating preserves the families, not their pooled color: each displayed revision gets its own hue.
    const exactStyles = await curveStyles();
    expect(new Set(exactStyles.map(style => style.family))).toEqual(new Set(originalStyles.map(style => style.family)));
    expect(new Set(exactStyles.map(style => style.color)).size).toBe(3);
    await page.getByLabel("Profile", { exact: true }).selectOption("variant-alt");
    await page.waitForSelector("#methodology");
    expect(await turnsBlock.locator(".mark-symbol path").count()).toBe(2);
    expect(await completionPoints()).toEqual([
      { profileId: "variant-alt", turn: 1, completed: 1, denominator: 3 },
      { profileId: "variant-alt", turn: 2, completed: 2, denominator: 3 },
    ]);
    await turnsBlock.locator(".distribution-details > summary").click();
    expect(await turnsBlock.innerText()).toContain("too-few-samples; small n");
    await turnsBlock.getByText("Every run, missing value and source field", { exact: true }).click();
    expect(await turnsBlock.innerText()).toContain("Not reached: no overall gate pass observed through iteration 2");
    expect(await turnsBlock.locator("details details code").count()).toBeGreaterThan(0);
    await page.getByLabel("Profile", { exact: true }).selectOption("");
    await page.getByLabel("Scenario", { exact: true }).selectOption("other-scenario");
    await page.waitForSelector("#methodology");
    expect(await turnsBlock.locator(".mark-symbol path").count()).toBe(1);
    expect((await completionPoints()).map(point => [point.turn, point.completed, point.denominator])).toEqual([[1, 0, 1], [2, 1, 1]]);
    await turnsBlock.locator(".distribution-details > summary").click();
    expect(await turnsBlock.innerText()).toContain("1 observed completions / 1 selected attempts; 0 not reached");
    await page.getByRole("checkbox", { name: "Aggregate versions", exact: true }).check();
    await page.getByLabel("Scenario", { exact: true }).selectOption("s");
    await page.waitForSelector("#methodology");
    expect(await turnPoints()).toEqual(beforeTurns);
    expect(await completionPoints()).toEqual(initialCompletion);
    expect(await curveStyles()).toEqual(originalStyles);

    // Explicit iteration members pair output prefixes at attempt grain, not by metric-slot cross joins.
    const pairedMembers = turnsMembers.flatMap(member => [1, 2, 3].map(iteration => ({
      id: `${member.run.id}/iteration/${iteration}`, run: member.run,
      input: { source: `${member.run.id}-${iteration}`, atif: { ...member.input.atif,
        session_id: `${member.run.id}-session-${iteration}`,
        steps: member.input.atif.steps.map((step, index) => ({ ...step,
          timestamp: new Date(Date.UTC(2026, 0, 1, iteration, 0, index)).toISOString() })) } },
    })));
    const pairedReport = buildInteractiveReport({
      title: "Output-prefix pairing fixture", taxonomy, members: pairedMembers, profiles: simulatorProfiles,
      baselineProfileId: "base", headlineMetric: { kind: "imported-gate", metric_key: "select" },
      importedResultKind: "scope-attempts", importedRuns: turnsReport.imported_results.runs.map(run => ({
        ...run, source_metrics: { token_usage: aggregateAttemptTokenUsage(
          pairedMembers.filter(member => member.run.id === run.id), "session-local/prompt-includes-cached") },
      })), results: [],
    });
    await page.evaluate(report => {
      document.querySelector("#simulator-fixture-data")!.textContent = JSON.stringify(report);
    }, pairedReport);
    await page.addScriptTag({ type: "module", content: `
      import { renderReport } from ${JSON.stringify(`/spfx/_import/${ui}`)};
      import * as runtime from ${JSON.stringify(`/spfx/_import/${vega}`)};
      document.querySelector("#simulator-fixture").replaceChildren();
      await renderReport(document.querySelector("#simulator-fixture"),
        JSON.parse(document.querySelector("#simulator-fixture-data").textContent), runtime);
    ` });
    await page.waitForSelector("#methodology");
    const outputPlot = page.locator("#output-tokens-vs-turns");
    await chooseFixtureScenario();
    const outputPoints = () => outputPlot.locator(".output_points path").evaluateAll(points => points.map(point =>
      (point as SVGPathElement & { __data__: { datum: {
        run_id: string; turn: number; output_tokens: number; outcome: string;
      } } }).__data__.datum).map(({ run_id, turn, output_tokens, outcome }) => ({ run_id, turn, output_tokens, outcome }))
      .sort((a, b) => a.run_id.localeCompare(b.run_id)));
    const allPairs = await outputPoints();
    const stepsPlot = page.locator("#output-tokens-vs-steps");
    const stepPoints = () => stepsPlot.locator(".output_points path").evaluateAll(points => points.map(point =>
      (point as SVGPathElement & { __data__: { datum: {
        run_id: string; turn: number; steps: number; output_tokens: number; outcome: string;
      } } }).__data__.datum).map(({ run_id, turn, steps, output_tokens, outcome }) => ({ run_id, turn, steps, output_tokens, outcome }))
      .sort((a, b) => a.run_id.localeCompare(b.run_id)));
    const expectedStepPoints = allPairs.map(point => ({ ...point, steps: Array.from({ length: point.turn }, (_, index) =>
      pairedMembers.find(member => member.id === `${point.run_id}/iteration/${index + 1}`)!.input.atif.steps.length)
      .reduce((sum, count) => sum + count, 0) }));
    expect(await stepPoints()).toEqual(expectedStepPoints);
    expect(await stepsPlot.innerText()).toContain("9/9 selected attempts have complete paired data");
    expect(await stepsPlot.innerText()).toContain("ALL canonical coding ATIF step records (user/system/agent)");
    expect(await stepsPlot.locator(".exploratory_contours path").count()).toBe(0);
    const verifyStepOverlay = async (completedConfigurations: number) => {
      const toggle = stepsPlot.getByRole("checkbox", { name: "Show bagplot / small-sample median and spokes", exact: true });
      const before = await stepPoints();
      expect(await toggle.isChecked()).toBe(false);
      expect(await stepsPlot.locator(".bagplot_medians path").count()).toBe(0);
      await toggle.check();
      await expect.poll(() => stepsPlot.locator(".bagplot_medians path").count()).toBe(completedConfigurations);
      expect(await stepPoints()).toEqual(before);
      // These small/collinear fixture groups must not acquire fictional bags or fence classifications.
      expect(await stepsPlot.locator(".bagplot_polygon path").count()).toBe(0);
      expect(await stepsPlot.locator(".bagplot_outliers path").count()).toBe(0);
      expect(await outputPlot.locator(".bagplot_medians path").count()).toBe(0);
      await toggle.uncheck();
      await expect.poll(() => stepsPlot.locator(".bagplot_medians path").count()).toBe(0);
      expect(await stepPoints()).toEqual(before);
    };
    await verifyStepOverlay(2);
    expect(allPairs).toHaveLength(9);
    expect(await outputPlot.innerText()).toContain("9/9 selected attempts have complete paired data");
    expect(await outputPlot.locator(".exploratory_contours path").count()).toBe(0);
    expect(await outputPlot.innerText()).not.toContain("density");
    expect(allPairs.find(point => point.run_id === "variant-alt-2")).toMatchObject({ turn: 2, outcome: "no-pass-observed" });
    expect(await outputPlot.locator(".output-turns-plot").getAttribute("aria-label")).toContain("scatter points");
    await page.getByRole("checkbox", { name: "Aggregate versions", exact: true }).uncheck();
    await page.waitForSelector("#methodology");
    expect(await outputPoints()).toEqual(allPairs);
    expect(await stepPoints()).toEqual(expectedStepPoints);
    await verifyStepOverlay(3);
    await stepsPlot.getByRole("checkbox", { name: "Show bagplot / small-sample median and spokes", exact: true }).check();
    await page.getByLabel("Profile", { exact: true }).selectOption("variant-alt");
    await page.waitForSelector("#methodology");
    expect(await outputPoints()).toEqual(allPairs.filter(point => point.run_id.startsWith("variant-alt-")));
    expect(await stepPoints()).toEqual(expectedStepPoints.filter(point => point.run_id.startsWith("variant-alt-")));
    await verifyStepOverlay(1);
    await page.getByLabel("Profile", { exact: true }).selectOption("");
    await page.getByLabel("Scenario", { exact: true }).selectOption("other-scenario");
    await page.waitForSelector("#methodology");
    expect(await outputPoints()).toMatchObject([{ run_id: "other-attempt", turn: 2 }]);
    expect(await stepPoints()).toMatchObject([{ run_id: "other-attempt", turn: 2,
      steps: pairedMembers.find(member => member.run.id === "other-attempt")!.input.atif.steps.length * 2 }]);
    await verifyStepOverlay(1);
    await page.getByLabel("Scenario", { exact: true }).selectOption("s");
    await page.getByRole("checkbox", { name: "Aggregate versions", exact: true }).check();
    await page.waitForSelector("#methodology");
    expect(await outputPoints()).toEqual(allPairs);
    expect(await stepPoints()).toEqual(expectedStepPoints);
    await verifyStepOverlay(2);
    // Constant fixture points overlap exactly; click the actual topmost drawn observation.
    await outputPlot.locator(".output_points path").last().click();
    await page.waitForSelector("#methodology");
    expect(await page.getByLabel("Profile", { exact: true }).inputValue()).not.toBe("");
    expect(await page.locator("#evidence").innerText()).toContain("/iteration/1");

    // One product contains several configured/native contexts; failed and absent evidence still count.
    const balanceReport = structuredClone(turnsReport);
    const changed = balanceReport.members.find(member => member.run.profile.id === "base" && member.run.scenario.id === "s")!;
    changed.evidence = { ...changed.evidence!, agent: { ...changed.evidence!.agent,
      version: "native-version-2", model_name: "native-model-2" } };
    const absent = balanceReport.members.find(member => member.run.id === "variant-alt-2")!;
    delete absent.evidence;
    balanceReport.imported_results.runs.find(run => run.id === absent.run.id)!.status = "Failed";
    await page.evaluate(report => {
      document.querySelector("#simulator-fixture-data")!.textContent = JSON.stringify(report);
    }, balanceReport);
    await page.addScriptTag({ type: "module", content: `
      import { renderReport } from ${JSON.stringify(`/spfx/_import/${ui}`)};
      import * as runtime from ${JSON.stringify(`/spfx/_import/${vega}`)};
      document.querySelector("#simulator-fixture").replaceChildren();
      await renderReport(document.querySelector("#simulator-fixture"),
        JSON.parse(document.querySelector("#simulator-fixture-data").textContent), runtime);
    ` });
    await page.waitForSelector("#methodology");
    const balance = page.locator("#context-balance");
    await chooseFixtureScenario();
    const balanceCells = () => balance.locator(".balance-cell-content").evaluateAll(cells => cells.map(cell => ({
      context: (cell as HTMLElement).dataset.contextId, product: (cell as HTMLElement).dataset.productId,
      count: Number((cell as HTMLElement).dataset.attemptCount),
    })));
    const pooledCells = await balanceCells();
    expect(await balance.getAttribute("data-attempt-count")).toBe("9");
    expect(await balance.locator('th[scope="row"]').count()).toBe(5);
    expect(pooledCells).toHaveLength(10);
    expect(pooledCells.reduce((sum, cell) => sum + cell.count, 0)).toBe(9);
    expect(await balance.locator('span[data-attempt-count="0"]').first().getAttribute("aria-label"))
      .toContain("availability/feasibility not established");
    const contextSummary = balance.locator('th[scope="row"] details > summary').first();
    await contextSummary.focus();
    await page.keyboard.press("Enter");
    expect(await balance.innerText()).toContain("native-version-2");
    const cellSummary = balance.locator('details.balance-cell-content > summary').first();
    await cellSummary.focus();
    await page.keyboard.press("Enter");
    const attemptSummary = balance.locator(".balance-attempt > summary").first();
    await attemptSummary.focus();
    await page.keyboard.press("Enter");
    await balance.locator(".balance-attempt[open] .readable-fields").first().waitFor({ state: "visible" });
    expect(await balance.innerText()).toContain("$.members[0].evidence.agent");
    expect(await balance.innerText()).toContain("profile-scoped");
    expect(await balance.innerText()).toContain("representativeness is not assessed");
    await page.getByRole("checkbox", { name: "Aggregate versions", exact: true }).uncheck();
    await page.waitForSelector("#methodology");
    expect(await balance.locator('th[scope="row"]').count()).toBe(5);
    expect((await balanceCells()).reduce((sum, cell) => sum + cell.count, 0)).toBe(9);
    await page.getByLabel("Profile", { exact: true }).selectOption("variant-alt");
    await page.waitForSelector("#methodology");
    expect(await balance.getAttribute("data-attempt-count")).toBe("3");
    expect((await balance.locator(".balance-attempt > summary").allTextContents()).join(" ")).toContain("Failed");
    await page.getByLabel("Profile", { exact: true }).selectOption("");
    await page.getByLabel("Scenario", { exact: true }).selectOption("other-scenario");
    await page.waitForSelector("#methodology");
    expect(await balance.getAttribute("data-attempt-count")).toBe("1");
    await page.getByLabel("Scenario", { exact: true }).selectOption("s");
    await page.getByRole("checkbox", { name: "Aggregate versions", exact: true }).check();
    await page.waitForSelector("#methodology");
    expect(await balanceCells()).toEqual(pooledCells);
    expect(external).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}, 60_000);
