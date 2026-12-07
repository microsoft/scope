// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { comparisonGroups, comparisonSelection, metricIdentity, profileGrouping, variantEffects } from "./comparison.js";

/** Text-only DOM construction: report strings never become HTML or executable cells. */
function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  if (tag === "pre") element.tabIndex = 0;
  return element;
}

/** Accessible equivalents remain usable without chart interactions or color perception. */
function table(headers, rows, caption) {
  const wrapper = node("div", undefined, "table-scroll");
  wrapper.tabIndex = 0;
  wrapper.setAttribute("role", "region");
  wrapper.setAttribute("aria-label", caption);
  const element = node("table");
  element.append(node("caption", caption));
  const head = node("thead");
  const header = node("tr");
  for (const label of headers) {
    const th = node("th", label);
    th.scope = "col";
    header.append(th);
  }
  head.append(header);
  const body = node("tbody");
  for (const row of rows) {
    const tr = node("tr");
    for (const value of row) {
      const td = node("td");
      td.append(value instanceof Node ? value : document.createTextNode(String(value ?? "—")));
      tr.append(td);
    }
    body.append(tr);
  }
  element.append(head, body);
  wrapper.append(element);
  return wrapper;
}

function rate(measure) {
  return measure && measure.denominator
    ? `${measure.numerator}/${measure.denominator} (${(100 * measure.numerator / measure.denominator).toFixed(0)}%)`
    : `Not assessed (0/${measure?.population ?? 0})`;
}

function delta(measure) {
  return measure.delta_pp === null ? "—" : `${measure.delta_pp > 0 ? "+" : ""}${measure.delta_pp.toFixed(1)} pp`;
}

/** Native Vega receives canonical Scope colors, without CSS-variable expressions. */
function themeColor(name) {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!value) throw new Error(`Missing Scope theme token ${name}; rebuild the report assets`);
  return name.startsWith("--status-") ? value : `hsl(${value.split(/\s+/).join(", ")})`;
}

/** Small trusted Vega grammar; all report content enters only data.values. */
function barSpec(rows, { x, label, title, zero = false, width = 620 }) {
  const color = themeColor;
  const annotationWidth = Math.max(140, ...rows.map(row => String(row.annotation ?? "").length * 7 + 16));
  return {
    $schema: "https://vega.github.io/schema/vega/v6.json",
    description: title, width, height: Math.max(100, rows.length * 36),
    padding: { left: 8, right: annotationWidth, top: 8, bottom: 8 },
    autosize: { type: "fit", contains: "padding" },
    data: [{ name: "rows", values: rows.map((row, index) => ({ ...row, row_index: index, row_label: row[label] })) }],
    signals: [{ name: "selected", value: null, on: [{ events: "rect:click", update: "datum" }] }],
    scales: [
      { name: "x", type: "linear", domain: zero ? [-100, 100] : { data: "rows", field: x }, range: "width", zero: true, nice: true },
      { name: "y", type: "band", domain: { data: "rows", field: "row_index" }, range: "height", padding: 0.3 },
    ],
    axes: [
      { orient: "bottom", scale: "x", title: zero ? "Difference from baseline (percentage points)" : title, grid: true },
      { orient: "left", scale: "y", labelLimit: 225, labelFontSize: 11, encode: { labels: { update: {
        text: { signal: "data('rows')[datum.value].row_label" },
        tooltip: { signal: "data('rows')[datum.value].row_label" },
      } } } },
    ],
    marks: [
      { type: "rect", aria: false, from: { data: "rows" }, encode: { enter: {
        x: { scale: "x", field: x }, x2: { scale: "x", value: 0 },
        y: { scale: "y", field: "row_index" }, height: { scale: "y", band: 1 },
        fill: [
          { test: "datum.verdict === 'Lift'", value: color("--status-success") },
          { test: "datum.verdict === 'Drag'", value: color("--status-danger") },
          { test: "datum.verdict === 'No change'", value: color("--input") },
          { value: color("--primary") },
        ],
        stroke: { value: color("--foreground") }, strokeWidth: { value: 0.5 },
        tooltip: { signal: "datum" }, cursor: { value: "pointer" },
      } } },
      { type: "text", aria: false, interactive: false, from: { data: "rows" }, encode: { enter: {
        x: { scale: "x", field: x, offset: 5 }, y: { scale: "y", field: "row_index", band: 0.5 },
        text: { field: "annotation" }, baseline: { value: "middle" }, fontSize: { value: 11 },
        fill: { value: color("--foreground") },
      } } },
    ],
    config: {
      font: getComputedStyle(document.body).fontFamily,
      axis: {
        labelColor: color("--muted-foreground"),
        titleColor: color("--foreground"),
        gridColor: color("--border"),
      },
    },
  };
}

/** Native Vega violins with every run dot, an IQR box, observed whiskers and median. */
function violinSpec(summaries, samples, definition, width) {
  const color = themeColor;
  const font = getComputedStyle(document.body).fontFamily;
  const measure = document.createElement("canvas").getContext("2d");
  if (!measure) throw new Error("Run metric charts require browser text measurement support");
  measure.font = `12px ${font}`;
  const largestTick = new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 })
    .format(Math.max(...summaries.map(row => row.max)) * 1.2);
  const leftPadding = definition.unit === "tokens" ? 64 : Math.max(64, Math.ceil(measure.measureText(largestTick).width) + 36);
  const plotWidth = width - leftPadding - 28;
  const labelWidth = Math.min(180, plotWidth / summaries.length - 20);
  // Keep the entire name, including distinguishing suffixes, within its column.
  const wrapLabel = label => {
    const lines = [];
    let line = "";
    for (const word of label.split(/\s+/)) {
      if (line && measure.measureText(`${line} ${word}`).width > labelWidth) {
        lines.push(line);
        line = "";
      }
      for (const character of `${line ? " " : ""}${word}`) {
        if (line && measure.measureText(line + character).width > labelWidth) {
          lines.push(line);
          line = "";
        }
        line += character;
      }
    }
    if (line) lines.push(line);
    return lines;
  };
  const rows = summaries.map((summary, index) => ({
    ...summary, profile_index: index,
    axis_label: [...wrapLabel(summary.profile_label), `n=${summary.n}`],
    annotation: summary.median === undefined ? "" : `${new Intl.NumberFormat("en-US", {
      notation: definition.unit === "tokens" ? "compact" : "standard", maximumFractionDigits: 2,
    }).format(summary.median)}${definition.unit === "seconds" ? " s" : ""}`,
  }));
  const stats = rows.filter(row => row.n > 0);
  const points = samples.filter(sample => sample.state === "available").map(sample => {
    const summary = rows.find(row => row.profile_id === sample.profile_id);
    const index = summary.valid_sample_ids.indexOf(sample.id);
    return { ...sample, profile_index: summary.profile_index, offset: summary.n === 1 ? 0 : (index / (summary.n - 1) - 0.5) * 0.45 };
  });
  const density = rows.flatMap(row => {
    const peak = Math.max(0, ...row.density.map(point => point.density));
    return row.density.map(point => ({ ...point, profile_index: row.profile_index, relative_width: point.density / peak }));
  });
  const min = stats.length ? Math.min(...stats.map(row => row.min)) : 0;
  const max = stats.length ? Math.max(...stats.map(row => row.max)) : 1;
  const span = max - min || Math.max(1, max * 0.1);
  const centralMin = Math.min(...stats.map(row => row.whisker_low));
  const centralMax = Math.max(...stats.map(row => row.whisker_high));
  const centralSpan = centralMax - centralMin || Math.max(1, centralMax * 0.1);
  return {
    $schema: "https://vega.github.io/schema/vega/v6.json",
    description: `${definition.label} by profile; all valid run samples, IQR box, median and 1.5 IQR whiskers.`,
    width: plotWidth, height: 380,
    padding: { left: leftPadding, right: 28, top: 48, bottom: 24 + Math.max(...rows.map(row => row.axis_label.length)) * 14 },
    // Fixed plot bounds prevent off-window tails from changing zoomed SVG layout.
    autosize: "none",
    data: [
      { name: "summaries", values: rows }, { name: "stats", values: stats },
      { name: "samples", values: points }, { name: "density", values: density },
    ],
    signals: [
      { name: "selected_run", value: null, on: [{ events: "@run_points:click", update: "datum" }] },
      { name: "central_range", value: false },
      { name: "full_domain", value: [Math.max(0, min - span * 0.08), max + span * 0.12] },
      { name: "central_domain", value: [Math.max(0, centralMin - centralSpan * 0.08), centralMax + centralSpan * 0.12] },
    ],
    scales: [
      { name: "profile", type: "band", domain: { data: "summaries", field: "profile_index" }, range: "width", padding: 0.15 },
      { name: "value", type: "linear", domain: { signal: "central_range ? central_domain : full_domain" }, range: "height", zero: false, nice: true },
    ],
    axes: [
      { orient: "left", scale: "value", title: definition.unit, grid: true, tickCount: 6, format: definition.unit === "tokens" ? "~s" : ",.6~f" },
      { orient: "bottom", scale: "profile", labelAlign: "center", labelBaseline: "top", labelLimit: 0, labelFontSize: 12, labelPadding: 12,
        encode: { labels: { update: {
          text: { signal: "data('summaries')[datum.value].axis_label" },
          tooltip: { signal: "data('summaries')[datum.value].profile_label + ' (n=' + data('summaries')[datum.value].n + ')'" },
          lineHeight: { value: 14 },
        } } } },
    ],
    marks: [
      { type: "group", aria: false, clip: true, from: { facet: { data: "density", name: "profile_density", groupby: "profile_index" } },
        encode: { update: { x: { scale: "profile", field: "profile_index" }, width: { scale: "profile", band: 1 }, height: { signal: "height" } } },
        marks: [{ type: "area", aria: false, from: { data: "profile_density" },
          encode: { update: {
            orient: { value: "horizontal" },
            x: { signal: "bandwidth('profile') * (0.5 - datum.relative_width * 0.45)" },
            width: { signal: "bandwidth('profile') * datum.relative_width * 0.9" },
            y: { scale: "value", field: "value" },
            fill: { value: color("--primary") }, fillOpacity: { value: 0.08 }, stroke: { value: color("--primary") },
          } } }] },
      { type: "rule", aria: false, clip: true, from: { data: "stats" }, encode: { update: {
        x: { scale: "profile", field: "profile_index", band: 0.5 },
        y: { scale: "value", field: "whisker_low" }, y2: { scale: "value", field: "whisker_high" },
        stroke: { value: color("--foreground") },
      } } },
      ...["whisker_low", "whisker_high"].map(field => ({ type: "rule", aria: false, clip: true, from: { data: "stats" }, encode: { update: {
        x: { scale: "profile", field: "profile_index", band: 0.36 }, x2: { scale: "profile", field: "profile_index", band: 0.64 },
        y: { scale: "value", field }, stroke: { value: color("--foreground") },
      } } })),
      { type: "rect", aria: false, clip: true, from: { data: "stats" }, encode: { update: {
        x: { scale: "profile", field: "profile_index", band: 0.35 }, x2: { scale: "profile", field: "profile_index", band: 0.65 },
        y: { scale: "value", field: "q3" }, y2: { scale: "value", field: "q1" },
        fill: { value: color("--card") }, stroke: { value: color("--foreground") },
      } } },
      { type: "rule", aria: false, clip: true, from: { data: "stats" }, encode: { update: {
        x: { scale: "profile", field: "profile_index", band: 0.35 }, x2: { scale: "profile", field: "profile_index", band: 0.65 },
        y: { scale: "value", field: "median" }, stroke: { value: color("--foreground") }, strokeWidth: { value: 2 },
      } } },
      { type: "symbol", name: "run_points", aria: false, clip: true, from: { data: "samples" }, encode: { update: {
        x: { signal: "scale('profile', datum.profile_index) + bandwidth('profile') * (0.5 + datum.offset)" },
        y: { scale: "value", field: "value" }, size: { value: 28 },
        fill: { value: color("--primary") }, stroke: { value: color("--card") }, strokeWidth: { value: 0.75 },
        cursor: { value: "pointer" }, tooltip: { signal: "datum" },
      } } },
      { type: "text", name: "median_labels", aria: false, interactive: false, from: { data: "stats" }, encode: { update: {
        x: { scale: "profile", field: "profile_index", band: 0.5 }, y: { value: -24 },
        text: { signal: "'Median ' + datum.annotation" }, align: { value: "center" }, fontWeight: { value: "bold" }, fontSize: { value: 12 },
        fill: { value: color("--foreground") },
      } } },
    ],
    config: { font, axis: { labelColor: color("--muted-foreground"), titleColor: color("--foreground"), gridColor: color("--border") } },
  };
}

/** Renders a self-contained data view; filtering never changes packaged records. */
export async function renderReport(surface, report, vega, presentation = {}) {
  // Framework's default shell omits language and restricts zoom; fix both
  // without hiding the SVG's descriptive label or its adjacent data tables.
  document.documentElement.lang ||= "en";
  const viewport = document.querySelector('meta[name="viewport"]');
  if (viewport) viewport.content = "width=device-width, initial-scale=1";
  surface.className = "taxonome-report";
  const views = [];
  const baseline = report.profiles.find(profile => profile.id === report.baseline_profile_id);
  const heading = node("header", undefined, "report-header");
  heading.append(node("div", "TAXONOME / DETERMINISTIC READOUT", "eyebrow"), node("h1", report.title),
    node("p", "Outcome differences, with every denominator and contributing record.", "subtitle"));
  const baselineBox = node("div", undefined, "baseline-box");
  const baselineMetadata = [baseline?.metadata?.harness, baseline?.metadata?.model].filter(value => typeof value === "string").join(" / ");
  baselineBox.append(node("strong", `Baseline · ${baseline?.label ?? "Missing baseline profile"}`),
    node("code", report.baseline_profile_id),
    node("span", baselineMetadata || "Exact profile identity"));
  heading.append(baselineBox);
  surface.append(heading);
  const navigation = node("nav", undefined, "section-nav");
  navigation.setAttribute("aria-label", "Report sections");
  for (const [id, label] of [["comparison", "01 Comparison"], ["coverage", "02 Coverage"], ["metrics", "03 Run metrics"], ["behavior", "04 Behaviors"], ["sources", "05 Sources"], ["evidence", "06 Evidence"], ["methodology", "07 Methodology"]]) {
    const link = node("a", label);
    link.href = `#${id}`;
    navigation.append(link);
  }
  surface.append(navigation);
  const filters = node("form", undefined, "filters");
  filters.addEventListener("submit", event => event.preventDefault());
  const select = (label, choices) => {
    const field = node("label", label);
    const input = node("select");
    input.setAttribute("aria-label", label);
    for (const [value, text] of choices) {
      const option = node("option", text);
      option.value = value;
      input.append(option);
    }
    field.append(input);
    filters.append(field);
    return input;
  };
  const scenario = select("Scenario", report.scenarios.map(item => [item.id, item.label]));
  const profile = select("Profile", [["", "All profiles"], ...report.profiles.map(item => [item.id, item.label])]);
  const behavior = select("Behavior", [["", "All taxonomy elements"], ...report.taxonomy.elements.map(item => [item.id, item.label])]);
  const metricKind = kind => kind === "taxonomy" ? "Taxonomy behavior" : kind === "imported-gate" ? "Legacy gate" : "Legacy criterion";
  surface.append(filters);
  const content = node("div");
  surface.append(content);
  let generation = 0;
  let selectedMemberId;
  let focusEvidence = false;
  let selectedMetricKey;
  let comparisonDetailsOpen = false;
  let groupingOpen = false;
  let focusGrouping = false;
  const expandedGroups = new Set();
  // These maps are intentionally confined to this renderer. They never enter the
  // report, downloads, browser storage or a subsequent page load.
  const surfaceOverrides = new Map();
  const surfaceCatalog = new Map();
  for (const definition of report.profiles) {
    for (const item of profileGrouping(definition, presentation).surfaces ?? []) {
      surfaceCatalog.set(JSON.stringify([item.kind, item.id]), item);
    }
  }
  const sourceCatalog = new Map(surfaceCatalog);

  /** Assigns an explicit combination to existing variants without interpreting their names. */
  function groupingEditor(block) {
    const editor = node("details", undefined, "surface-grouping");
    editor.open = groupingOpen;
    const title = node("summary", "Classify surfaces / adjust grouping · this page only");
    editor.append(title, node("p", "Choose the variants and explicit product identities yourself. Nothing is saved or exported; reloading restores source grouping. Empty extension lists and untyped names are not verified product identities.", "muted"));
    const fields = node("div", undefined, "grouping-grid");
    const field = (label, input) => {
      const wrapper = node("label", label);
      input.setAttribute("aria-label", label);
      wrapper.append(input);
      fields.append(wrapper);
      return input;
    };
    const variants = field("Variants to assign", node("select"));
    variants.multiple = true;
    variants.size = Math.min(7, report.profiles.length);
    for (const definition of report.profiles) {
      const option = node("option", `${definition.id === report.baseline_profile_id ? "Baseline · " : ""}${definition.label}`);
      option.value = definition.id;
      variants.append(option);
    }
    const surfaces = field("Surface combination to assign", node("select"));
    surfaces.multiple = true;
    surfaces.size = 7;
    const fillCatalog = () => {
      const selected = new Set([...surfaces.selectedOptions].map(option => option.value));
      surfaces.replaceChildren();
      for (const [key, item] of surfaceCatalog) {
        const option = node("option", `${item.kind} · ${item.label} (${item.id})`);
        option.value = key;
        option.selected = selected.has(key);
        surfaces.append(option);
      }
    };
    fillCatalog();
    const kind = field("New surface type", node("select"));
    for (const [value, label] of [["cli", "CLI"], ["mcp-server", "MCP server"], ["skill", "Skill"], ["other", "Other"]]) {
      const option = node("option", label);
      option.value = value;
      kind.append(option);
    }
    const identity = field("New surface identity", node("input"));
    identity.placeholder = "Stable product ID, not a profile name";
    const label = field("New surface label", node("input"));
    label.placeholder = "Human-readable product name";
    const message = node("p", `${surfaceOverrides.size} manually assigned variants. ${surfaceCatalog.size} explicit surface identities available.`, "muted");
    message.setAttribute("role", "status");
    const add = node("button", "Add surface identity");
    add.type = "button";
    add.addEventListener("click", () => {
      if (!identity.value.trim() || !label.value.trim()) {
        message.textContent = "Enter both a nonempty stable surface identity and its display label.";
        return;
      }
      const item = { kind: kind.value, id: identity.value.trim(), label: label.value.trim() };
      const key = JSON.stringify([item.kind, item.id]);
      if (surfaceCatalog.has(key)) {
        message.textContent = "That type/identity already exists; select it in the combination list.";
        return;
      }
      surfaceCatalog.set(key, item);
      fillCatalog();
      surfaces.lastElementChild.selected = true;
      message.textContent = "Identity added in memory. Select variants and assign the selected combination.";
    });
    fields.append(add);
    const actions = node("div", undefined, "grouping-actions");
    for (const [text, action] of [
      ["Assign selected combination", ids => {
        const combination = [...surfaces.selectedOptions].map(option => surfaceCatalog.get(option.value));
        if (!combination.length) { message.textContent = "Select at least one explicit identity, or use Mark no added surfaces."; return false; }
        for (const id of ids) surfaceOverrides.set(id, combination);
      }],
      ["Mark no added surfaces", ids => { for (const id of ids) surfaceOverrides.set(id, []); }],
      ["Restore source grouping for selected variants", ids => { for (const id of ids) surfaceOverrides.delete(id); }],
    ]) {
      const button = node("button", text);
      button.type = "button";
      button.addEventListener("click", () => {
        const ids = [...variants.selectedOptions].map(option => option.value);
        if (!ids.length) { message.textContent = "Select at least one existing variant to assign."; return; }
        if (action(ids) === false) return;
        focusGrouping = true;
        refresh();
      });
      actions.append(button);
    }
    const reset = node("button", "Reset all manual grouping");
    reset.type = "button";
    reset.addEventListener("click", () => {
      surfaceOverrides.clear();
      surfaceCatalog.clear();
      for (const [key, item] of sourceCatalog) surfaceCatalog.set(key, item);
      focusGrouping = true;
      refresh();
    });
    actions.append(reset);
    editor.append(fields, actions, message);
    block.append(editor);
    if (focusGrouping) { title.focus(); focusGrouping = false; }
  }

  async function render() {
    const current = ++generation;
    for (const view of views.splice(0)) view.finalize();
    content.replaceChildren();
    const members = report.members.filter(member => member.run.scenario.id === scenario.value && (!profile.value || member.run.profile.id === profile.value));
    const section = (id, title, description) => {
      const block = node("section");
      block.id = id;
      block.append(node("h2", title), node("p", description, "section-description"));
      content.append(block);
      return block;
    };
    const chart = async (block, rows, options) => {
      if (!rows.length) {
        block.append(node("p", "No comparable measurements in this view. Missing is not zero.", "empty-state"));
        return;
      }
      const target = node("div", undefined, "vega-chart");
      target.tabIndex = 0;
      target.setAttribute("role", "region");
      target.setAttribute("aria-label", `${options.title}; horizontally scrollable on narrow screens`);
      block.append(target);
      const view = new vega.View(vega.parse(barSpec(rows, { ...options, width: Math.max(640, Math.min(960, surface.clientWidth - 64)) })), { renderer: "svg" }).initialize(target).hover();
      views.push(view);
      view.addSignalListener("selected", (_name, value) => {
        if (value?.profile_id) {
          profile.value = value.profile_id;
          if (value.element_id || value.kind === "taxonomy") behavior.value = value.element_id ?? value.metric_key;
          refresh();
        }
      });
      await view.runAsync();
      if (current !== generation) view.finalize();
    };
    const summary = section("comparison", "01 / Baseline-relative comparison", "Unpaired descriptive rates, not causal effects. Lift and drag use an explicit direction; legacy pass rate is higher-is-better.");
    const selection = comparisonSelection(report, presentation, scenario.value, profile.value, selectedMetricKey);
    const selectedDefinition = selection.selected;
    const comparisons = selection.comparisons;
    summary.append(node("h3", selectedDefinition?.label ?? "No configured primary outcome", "selected-metric"));
    if (selectedDefinition) summary.append(node("p", `${metricKind(selectedDefinition.kind)} · Exact metric identity: ${selectedDefinition.metric_key}`, "metric-identity"));
    summary.append(node("p", "Visual groups only; rates and medians remain per variant, with no overall score. Extension-only names are untyped. — means no valid recorded measurement.", "muted"));
    const headers = ["Surface combination / variants", "Baseline → profile", "Lift / drag", "Assessed / population", "Median coding (s)", "Median tokens"];
    const grouped = table(headers, [], "Per-variant comparison · no pooled rates or medians");
    grouped.classList.add("surface-comparison");
    const groupTable = grouped.querySelector("table");
    groupTable.querySelector("tbody").remove();
    const metricSummary = (profileId, metricId) => {
      const values = report.run_metrics?.summaries.find(item => item.scenario_id === scenario.value && item.profile_id === profileId && item.metric_id === metricId);
      if (!values) return "No recorded metric summary";
      if (!values.n) return `— (n=0/${values.population})`;
      if (!Number.isFinite(values.median)) throw new Error(`Missing finite median for ${profileId}/${metricId}`);
      const value = Number.isInteger(values.median) ? values.median.toLocaleString("en-US") : String(values.median);
      return `${value}${metricId === "coding_seconds" ? " s" : ""} (n=${values.n}/${values.population})`;
    };
    const values = item => {
      const effect = node("span", undefined, `compact-effect ${item.verdict.toLowerCase().replaceAll(" ", "-")}`);
      if (item.verdict === "Lift" || item.verdict === "Drag") {
        const indicator = node("span", item.verdict === "Lift" ? "↑" : "↓", "effect-indicator");
        indicator.setAttribute("aria-hidden", "true");
        effect.append(indicator);
      }
      effect.append(node("strong", delta(item), "effect-delta"),
        node("span", `· ${item.profile_id === report.baseline_profile_id ? "Reference" : item.verdict}`, "effect-verdict"));
      return [
        `${rate(item.baseline)} → ${rate(item)}`, effect,
        `${item.denominator}/${item.population} (base ${item.baseline?.denominator ?? 0}/${item.baseline?.population ?? 0})`,
        metricSummary(item.profile_id, "coding_seconds"), metricSummary(item.profile_id, "total_tokens"),
      ];
    };
    for (const [index, group] of comparisonGroups(report, presentation, comparisons, surfaceOverrides).entries()) {
      const body = node("tbody");
      body.dataset.surfaceGroup = group.key;
      const overview = node("tr", undefined, "group-overview");
      const name = node("td");
      name.append(node("strong", `${group.baseline ? "Baseline · " : ""}${group.label}`, "surface-label"));
      const expand = node("button", `+ ${group.variants.length}`);
      expand.type = "button";
      expand.setAttribute("aria-label", `Show variants for ${group.label}`);
      expand.title = `${group.variants.length} variant${group.variants.length === 1 ? "" : "s"} · expand`;
      expand.setAttribute("aria-controls", `surface-variants-${index}`);
      expand.setAttribute("aria-expanded", String(expandedGroups.has(group.key)));
      name.append(expand);
      overview.append(name);
      const effects = variantEffects(group.variants.map(item => item.comparison));
      const overviewValues = group.variants.length === 1 ? values(group.variants[0].comparison)
        : ["Per-variant values below", `${effects.label} · ${effects.description}`, `${group.variants.length} separate variants`, "Not pooled · expand", "Not pooled · expand"];
      for (const value of overviewValues) {
        const cell = node("td");
        cell.append(value instanceof Node ? value : document.createTextNode(String(value)));
        overview.append(cell);
      }
      const detailRow = node("tr", undefined, "group-variants");
      detailRow.id = `surface-variants-${index}`;
      detailRow.hidden = !expandedGroups.has(group.key);
      const detailCell = node("td");
      detailCell.colSpan = headers.length;
      detailCell.append(table(["Variant / identity / grouping source", ...headers.slice(1), "Inspect"], group.variants.map(variant => {
        const identity = node("div");
        identity.append(node("strong", variant.profile.label), node("code", variant.profile.id), node("small", variant.grouping.source, "muted"));
        const inspect = node("button", "Inspect variant");
        inspect.type = "button";
        inspect.addEventListener("click", () => { profile.value = variant.profile.id; refresh(); });
        return [identity, ...values(variant.comparison), inspect];
      }), `${group.label} · individual variant measurements; no aggregation`));
      detailRow.append(detailCell);
      expand.addEventListener("click", () => {
        detailRow.hidden = !detailRow.hidden;
        expand.setAttribute("aria-expanded", String(!detailRow.hidden));
        expand.textContent = `${detailRow.hidden ? "+" : "−"} ${group.variants.length}`;
        if (detailRow.hidden) expandedGroups.delete(group.key);
        else expandedGroups.add(group.key);
      });
      body.append(overview, detailRow);
      groupTable.append(body);
    }
    grouped.setAttribute("aria-label", "Surface comparison table; horizontally scrollable with Left and Right arrow keys");
    summary.append(grouped, node("p", "On narrow screens, scroll the table horizontally; focus it and use Left/Right arrow keys.", "table-scroll-hint muted"));
    if (!comparisons.length || !comparisons.some(item => item.profile_id !== report.baseline_profile_id && item.delta_pp !== null)) {
      summary.append(node("p", "Not comparable for this outcome/cohort: a complete compatible baseline and assessed variant are required. Missing assessments are not zero or favorable lift.", "notice"));
    }
    groupingEditor(summary);
    const details = node("details", undefined, "comparison-details");
    details.open = comparisonDetailsOpen;
    details.append(node("summary", "Charts, comparable alternatives & measurement coverage"));
    const alternativeLabel = node("label", "Comparison measurement", "secondary-measurement");
    const alternative = node("select");
    alternative.setAttribute("aria-label", "Comparison measurement");
    for (const definition of [selection.primary, ...selection.alternatives].filter(Boolean)) {
      const option = node("option", `${definition === selection.primary ? "Primary outcome" : metricKind(definition.kind)} · ${definition.label}`);
      option.value = metricIdentity(definition);
      alternative.append(option);
    }
    if (selectedDefinition) alternative.value = metricIdentity(selectedDefinition);
    alternative.addEventListener("change", () => { selectedMetricKey = alternative.value; refresh(); });
    alternativeLabel.append(alternative);
    details.append(alternativeLabel, node("p", `${selection.alternatives.length} comparable alternative measurements; ${selection.unavailable.length} measurements unavailable for a non-baseline comparison in this cohort. Unavailable measurements remain in coverage and complete JSON, not in the alternative picker.`, "muted"));
    const unavailable = node("details", undefined, "measurement-availability");
    unavailable.append(node("summary", `Unavailable measurements (${selection.unavailable.length})`),
      table(["Measurement", "Source", "Comparison state"], selection.unavailable.map(item => [item.label, metricKind(item.kind), "No compatible assessed non-baseline comparison"]), "Unavailable comparison measurements · retained, not scored as zero"));
    details.append(unavailable);
    summary.append(details);
    await chart(details, comparisons.filter(item => item.delta_pp !== null).map(item => ({
      ...item, profile: report.profiles.find(entry => entry.id === item.profile_id)?.label ?? item.profile_id,
      annotation: `${delta(item)} · ${item.verdict}`,
    })), { x: "delta_pp", label: "profile", title: selectedDefinition?.kind === "taxonomy" ? "Baseline-relative behavior prevalence delta" : "Baseline-relative pass-rate delta", zero: true });
    if (current !== generation) return;
    const outcomeLabel = selectedDefinition?.kind === "taxonomy" ? "observed" : "pass";
    details.append(table(["Profile", "Metric", `Profile ${outcomeLabel} / assessed`, `Baseline ${outcomeLabel} / assessed`, "Population (profile / baseline)", "Delta", "Verdict"],
      comparisons.map(item => [report.profiles.find(entry => entry.id === item.profile_id)?.label, item.label, rate(item), rate(item.baseline), `${item.population} / ${item.baseline?.population ?? 0}`, delta(item), item.verdict]), `Headline comparison · ${metricKind(selectedDefinition?.kind)}`));

    const coverage = section("coverage", "02 / Population & outcome coverage", "All selected members and evaluation states are retained. Pass/fail denominators exclude skipped, absent and non-applicable verdicts; incomplete cohorts are not comparable.");
    const states = ["observed", "negative", "indeterminate", "inapplicable", "failed", "missing", "not-evaluable"];
    const slots = members.flatMap(member => member.coverage.filter(item => !behavior.value || item.element_id === behavior.value));
    const counts = states.map(state => ({ state, count: slots.filter(item => item.state === state).length }));
    coverage.append(node("p", `${members.length} / ${report.members.length} packaged trajectories in view · ${new Set(members.map(member => member.run.id)).size} distinct runs · ${report.profiles.length} packaged profiles`, "population"));
    coverage.append(table(["Taxonomy coverage state", "Member × element slots"], counts.map(item => [item.state, item.count]), "Complete taxonomy assessment coverage"));
    const missing = counts.find(item => item.state === "missing").count;
    if (missing) coverage.append(node("p", `${missing} taxonomy evaluation slots are missing. No model was called. Imported legacy behavior prose is excluded; a one-time evaluation requires separate approval.`, "notice"));
    const runs = report.imported_results.runs.filter(run => members.some(member => member.run.id === run.id));
    const outcomes = [...new Set(runs.map(run => run.status))].map(status => ({ status, count: runs.filter(run => run.status === status).length }));
    await chart(coverage, outcomes.map(item => ({ ...item, annotation: `${item.count} runs` })), { x: "count", label: "status", title: "Imported run outcome count" });
    if (current !== generation) return;
    coverage.append(table(["Imported run status", "Run count"], outcomes.map(item => [item.status, item.count]), "Imported outcome coverage"));

    const metricSection = section("metrics", "03 / Coding duration & token distributions",
      "All valid recorded samples are retained; full-range view shows every tail. Coding-stage seconds are not wall-clock elapsed time; reported tokens are not dollar cost. Small-sample densities are descriptive only.");
    if (report.run_metrics) {
      const metricGrid = node("div", undefined, "distribution-grid");
      metricSection.append(metricGrid, node("p", report.run_metrics.methodology, "muted"));
      const inspect = sample => {
        profile.value = sample.profile_id;
        selectedMemberId = sample.member_ids[0];
        focusEvidence = true;
        refresh();
      };
      for (const definition of report.run_metrics.definitions) {
        const block = node("article", undefined, "distribution");
        block.dataset.metric = definition.id;
        block.append(node("h3", `${definition.label}${definition.unit === "seconds" ? " (seconds)" : ""}`), node("p", definition.description, "muted"));
        metricGrid.append(block);
        const summaries = report.run_metrics.summaries.filter(item => item.metric_id === definition.id &&
          item.scenario_id === scenario.value && (!profile.value || item.profile_id === profile.value))
          .map(item => ({ ...item, profile_label: `${item.profile_id === report.baseline_profile_id ? "Baseline · " : ""}${report.profiles.find(entry => entry.id === item.profile_id)?.label ?? item.profile_id}` }))
          .sort((a, b) => a.profile_id === report.baseline_profile_id ? -1 : b.profile_id === report.baseline_profile_id ? 1 :
            report.profiles.findIndex(item => item.id === a.profile_id) - report.profiles.findIndex(item => item.id === b.profile_id));
        const samples = report.run_metrics.samples.filter(item => item.metric_id === definition.id &&
          item.scenario_id === scenario.value && (!profile.value || item.profile_id === profile.value));
        const measured = summaries.filter(item => item.n > 0);
        const missingRuns = summaries.reduce((count, item) => count + item.missing, 0);
        const invalidRuns = summaries.reduce((count, item) => count + item.invalid, 0);
        if (missingRuns || invalidRuns) block.append(node("p",
          `${summaries.length - measured.length} of ${summaries.length} profiles have no recorded ${definition.unit === "seconds" ? "duration" : "token"} measurements (n=0). ${missingRuns} missing run values; ${invalidRuns} invalid. Every cohort remains in the statistics table and complete JSON.`,
          "notice"));
        if (samples.some(sample => sample.state === "available")) {
          const rangeLabel = node("label", `${definition.label} view`, "distribution-controls");
          const range = node("select");
          range.setAttribute("aria-label", `${definition.label} view`);
          for (const [value, text] of [["full", "Full range · every recorded sample (default)"],
            ["central", "Central range · 1.5 IQR whisker window (tails may be outside view)"]]) {
            const option = node("option", text);
            option.value = value;
            range.append(option);
          }
          rangeLabel.append(range);
          const rangeStatus = node("p", undefined, "muted range-status");
          rangeStatus.setAttribute("role", "status");
          block.append(rangeLabel, rangeStatus);
          const target = node("div", undefined, "vega-chart");
          target.tabIndex = 0;
          target.setAttribute("role", "region");
          target.setAttribute("aria-label", `${definition.label} violin plot; scroll horizontally on narrow screens`);
          block.append(target);
          const view = new vega.View(vega.parse(violinSpec(measured, samples, definition,
            Math.max(640, target.clientWidth, measured.length * 150 + 100))), { renderer: "svg" }).initialize(target).hover();
          views.push(view);
          view.addSignalListener("selected_run", (_name, sample) => { if (sample) inspect(sample); });
          // Change only the axis window: never refit density or recompute summaries.
          const updateRange = async () => {
            await view.signal("central_range", range.value === "central").runAsync();
            if (current !== generation) return;
            const [low, high] = view.scale("value").domain();
            const valid = samples.filter(sample => sample.state === "available");
            const outside = valid.filter(sample => sample.value < low || sample.value > high).length;
            rangeStatus.textContent = range.value === "central"
              ? `Central range: ${outside} of ${valid.length} recorded samples are outside this axis window. Choose Full range to see every tail. Densities and summary statistics still use every sample.`
              : `Full range: all ${valid.length} recorded samples and tails are plotted. Median labels are above their profile columns; scroll horizontally if more profiles extend beyond the chart.`;
          };
          range.addEventListener("change", () => {
            void updateRange().catch(error => {
              rangeStatus.setAttribute("role", "alert");
              rangeStatus.textContent = `Chart range update failed: ${error.message}`;
            });
          });
          await updateRange();
          if (current !== generation) { view.finalize(); return; }
        } else block.append(node("p", `No recorded ${definition.unit === "seconds" ? "duration" : "token"} measurements for this selection. Missing values are not zero.`, "notice"));
        block.append(table(["Profile", "n / population", "Missing", "Invalid", "Min", "Q1", "Median", "Q3", "Max", "Whiskers", "Tail samples", "Density"],
          summaries.map(item => [item.profile_label, `${item.n} / ${item.population}`, item.missing, item.invalid,
            item.min, item.q1, item.median, item.q3, item.max,
            item.n ? `${item.whisker_low}–${item.whisker_high}` : "—",
            item.outlier_sample_ids.length, item.n > 0 && item.n < 10 ? `${item.density_state}; small n` : item.density_state]),
          `${definition.label}: complete descriptive statistics; no samples excluded`));
        const details = node("details");
        details.append(node("summary", "Every run, missing value and source field"));
        details.append(table(["Profile", "Run", definition.unit, "State / reason", "Original source field", "Evidence"],
          samples.map(sample => {
            const button = node("button", "Inspect run");
            button.type = "button";
            button.addEventListener("click", () => inspect(sample));
            return [report.profiles.find(item => item.id === sample.profile_id)?.label, sample.run_id,
              sample.value, sample.reason ?? sample.state, sample.source_path, button];
          }), `${definition.label}: every retained run metric and evidence association`));
        block.append(details);
      }
    } else metricSection.append(node("p", "Run-metric data is not packaged; refresh prepared data to enable these plots.", "notice"));

    const behaviors = section("behavior", "04 / Behaviors & compatible cohorts", "Prevalence = observed / (observed + negative). Missing and non-positive states remain available in coverage and evidence. Undirected frequencies are differences, never lift.");
    const behaviorRows = report.comparisons.filter(item => item.scenario_id === scenario.value && item.kind === "taxonomy" &&
      (!profile.value || item.profile_id === profile.value) && (!behavior.value || item.metric_key === behavior.value));
    await chart(behaviors, behaviorRows.filter(item => item.denominator > 0).map(item => ({
      ...item, cohort: `${report.profiles.find(entry => entry.id === item.profile_id)?.label} / ${item.label}`,
      prevalence: 100 * item.numerator / item.denominator, annotation: rate(item),
    })), { x: "prevalence", label: "cohort", title: "Taxonomy behavior prevalence (%)" });
    if (current !== generation) return;
    behaviors.append(table(["Profile / behavior", "Observed / assessed", "Selected trajectories", "Direction", "Delta", "Interpretation"],
      behaviorRows.map(item => [`${report.profiles.find(entry => entry.id === item.profile_id)?.label} / ${item.label}`, rate(item), item.population, item.direction, delta(item), item.verdict]), "Taxonomy behavior prevalence and baseline comparisons"));
    const allDetails = node("details");
    allDetails.append(node("summary", "Every imported criterion and gate comparison"));
    const allComparisons = report.comparisons.filter(item => item.scenario_id === scenario.value && item.kind !== "taxonomy" && (!profile.value || item.profile_id === profile.value));
    allDetails.append(table(["Profile", "Kind", "Measurement", "Profile", "Baseline", "Delta", "Verdict"],
      allComparisons.map(item => [report.profiles.find(entry => entry.id === item.profile_id)?.label, item.kind, item.label, rate(item), rate(item.baseline), delta(item), item.verdict]), "Full criteria/gate comparisons; no averages"));
    behaviors.append(allDetails);

    const sources = section("sources", "05 / Source attribution", "Attribution is derived only from validated taxonomy occurrence evidence and normalized available_sources, not legacy AI conclusions.");
    const sourceRows = report.aggregates.groups.filter(group => group.scenario.id === scenario.value && (!profile.value || group.profile.id === profile.value)).flatMap(group =>
      group.behaviors.filter(item => !behavior.value || item.element_id === behavior.value).flatMap(item =>
        item.sources.map(source => ({
          profile_id: group.profile.id,
          element_id: item.element_id,
          label: `${group.profile.label} / ${item.label} / ${source.source.label ?? source.source.id}`,
          count: source.occurrences, runs: source.distinct_runs, evidence: source.evidence,
        }))));
    await chart(sources, sourceRows.map(item => ({ ...item, annotation: `${item.count} occurrences` })), { x: "count", label: "label", title: "Attributed taxonomy occurrences" });
    if (current !== generation) return;
    sources.append(table(["Profile / behavior / source", "Occurrences", "Distinct trajectories", "Evidence references"],
      sourceRows.map(item => [item.label, item.count, item.runs, JSON.stringify(item.evidence)]), "Source attribution with exact contributing references"));

    const evidence = section("evidence", "06 / Contributing records & readable evidence", "Choose any trajectory to inspect original normalized steps, complete assessment envelopes, non-positive states and separately typed legacy verdicts.");
    const picker = node("select");
    picker.setAttribute("aria-label", "Evidence trajectory");
    for (const member of members) {
      const option = node("option", `${member.run.profile.label} / ${member.run.id} / ${member.id}`);
      option.value = member.id;
      picker.append(option);
    }
    if (members.some(member => member.id === selectedMemberId)) picker.value = selectedMemberId;
    const evidenceBody = node("div");
    evidence.append(picker, evidenceBody);
    function showEvidence() {
      evidenceBody.replaceChildren();
      const member = members.find(item => item.id === picker.value);
      if (!member) return;
      const records = report.evaluations.filter(record => record.member_id === member.id &&
        (!behavior.value || record.evaluation.element.id === behavior.value));
      evidenceBody.append(node("h3", `${member.run.id} · ${member.input_state}`));
      evidenceBody.append(table(["Element", "State", "Retained evaluation"], member.coverage.filter(item => !behavior.value || item.element_id === behavior.value)
        .map(item => [item.element_id, item.state, item.evaluation_id ?? "No evaluation exists"]), "Selected trajectory evaluation coverage"));
      const details = (title, value, open = false) => {
        const block = node("details");
        block.open = open;
        block.append(node("summary", title));
        const pre = node("pre", JSON.stringify(value, null, 2));
        block.append(pre);
        evidenceBody.append(block);
      };
      for (const record of records) {
        const block = node("article", undefined, "evaluation");
        block.id = record.id;
        block.append(node("h4", `${record.id} · ${record.evaluation.element.label}`));
        evidenceBody.append(block);
        details("Complete validated evaluation (including observations and provenance)", record.evaluation, true);
        for (const reference of record.resolved_evidence) {
          details(`Occurrence ${reference.occurrence + 1} · ${reference.role} · ${reference.path}`, reference.node, true);
        }
      }
      const imported = report.imported_results.runs.find(run => run.id === member.run.id);
      if (imported) details("Imported legacy criteria and gates (not taxonomy assessments)", imported, true);
      for (const failure of report.failure_records ?? []) {
        if (failure.member_id === member.id) details(`Persisted root failure · ${failure.id}`, failure.failure, true);
      }
      if (member.input_error) details("Input normalization failure", { error: member.input_error, diagnostic: member.diagnostic }, true);
      for (const [index, step] of (member.evidence?.steps ?? []).entries()) {
        details(`Step ${index + 1} · ${step.source ?? step.role ?? "trajectory evidence"} · ${step.step_id ?? ""}`, step);
      }
      details("Input identity and normalization provenance", { source: member.source, identity: member.identity, origin: member.origin, provenance: member.provenance });
    }
    picker.addEventListener("change", () => { selectedMemberId = picker.value; showEvidence(); });
    showEvidence();
    if (focusEvidence) { focusEvidence = false; picker.focus(); picker.scrollIntoView({ block: "start" }); }
    evidence.append(table(["Packaged member", "Run", "Profile", "Input state", "Evaluation records"], members.map(member => [
      member.id, member.run.id, member.run.profile.label, member.input_state,
      report.evaluations.filter(record => record.member_id === member.id).map(record => record.id).join(", ") || "Missing",
    ]), "Complete filtered manifest (no sampling)"));
    const methodology = section("methodology", "07 / Methodology, definitions & provenance", "Phase 1 is a complete deterministic product. No report-generation AI, credentials, reevaluation or narrative dependency.");
    methodology.append(table(["Definition", "Contract"], Object.entries(report.methodology), "Measurement definitions"));
    const provenance = node("pre", JSON.stringify({
      schema_version: report.schema_version, taxonomy: report.taxonomy, provenance: report.provenance,
      failures: report.failures, baseline_profile_id: report.baseline_profile_id,
    }, null, 2));
    const provenanceDetails = node("details");
    provenanceDetails.append(node("summary", "Pinned taxonomy, source inventory and complete provenance"), provenance);
    methodology.append(provenanceDetails);
    const download = node("a", "Download authoritative complete report JSON");
    const blob = URL.createObjectURL(new Blob([JSON.stringify(report)], { type: "application/json" }));
    download.href = blob;
    download.download = "report.json";
    methodology.append(download);
    views.push({ finalize() { URL.revokeObjectURL(blob); } });
  }
  function refresh() {
    // Native toggle events are queued: read live state before replacing controls.
    const comparisonPanel = content.querySelector(".comparison-details");
    const groupingPanel = content.querySelector(".surface-grouping");
    if (comparisonPanel) comparisonDetailsOpen = comparisonPanel.open;
    if (groupingPanel) groupingOpen = groupingPanel.open;
    void render().catch(error => {
      content.replaceChildren(node("p", `Report render failed: ${error.message}`, "notice"));
    });
  }
  for (const input of [scenario, profile, behavior]) input.addEventListener("change", refresh);
  await render();
  return () => { ++generation; for (const view of views) view.finalize(); };
}
