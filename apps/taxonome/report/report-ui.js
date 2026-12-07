// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Text-only DOM construction: report strings never become HTML or executable cells. */
function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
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

/** Small trusted Vega grammar; all report content enters only data.values. */
function barSpec(rows, { x, label, title, zero = false, width = 620 }) {
  const color = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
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
          { test: "datum.verdict === 'Lift'", value: color("--cp-success") },
          { test: "datum.verdict === 'Drag'", value: color("--cp-danger") },
          { test: "datum.verdict === 'No change'", value: color("--cp-border-strong") },
          { value: color("--cp-accent") },
        ],
        stroke: { value: color("--cp-text") }, strokeWidth: { value: 0.5 },
        tooltip: { signal: "datum" }, cursor: { value: "pointer" },
      } } },
      { type: "text", aria: false, interactive: false, from: { data: "rows" }, encode: { enter: {
        x: { scale: "x", field: x, offset: 5 }, y: { scale: "y", field: "row_index", band: 0.5 },
        text: { field: "annotation" }, baseline: { value: "middle" }, fontSize: { value: 11 },
        fill: { value: getComputedStyle(document.documentElement).getPropertyValue("--cp-text").trim() },
      } } },
    ],
    config: {
      axis: {
        labelColor: getComputedStyle(document.documentElement).getPropertyValue("--cp-text-soft").trim(),
        titleColor: getComputedStyle(document.documentElement).getPropertyValue("--cp-text").trim(),
        gridColor: getComputedStyle(document.documentElement).getPropertyValue("--cp-border").trim(),
      },
    },
  };
}

/** Renders a self-contained data view; filtering never changes packaged records. */
export async function renderReport(surface, report, vega) {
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
  for (const [id, label] of [["comparison", "01 Comparison"], ["coverage", "02 Coverage"], ["behavior", "03 Behaviors"], ["sources", "04 Sources"], ["evidence", "05 Evidence"], ["methodology", "06 Methodology"]]) {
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
  const metrics = [...new Map(report.comparisons
    .map(item => [JSON.stringify([item.kind, item.metric_key]), item])).values()];
  const metric = select("Headline metric", metrics.map(item => [JSON.stringify([item.kind, item.metric_key]), `${metricKind(item.kind)} · ${item.label}`]));
  const initial = metrics.find(item => item.kind === report.headline_metric?.kind && item.metric_key === report.headline_metric?.metric_key) ?? metrics[0];
  if (initial) metric.value = JSON.stringify([initial.kind, initial.metric_key]);
  surface.append(filters);
  const content = node("div");
  surface.append(content);
  let generation = 0;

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
    const selectedMetric = metric.value ? JSON.parse(metric.value) : [];
    const selectedDefinition = metrics.find(item => item.kind === selectedMetric[0] && item.metric_key === selectedMetric[1]);
    summary.append(node("h3", selectedDefinition ? `${metricKind(selectedDefinition.kind)} · ${selectedDefinition.label}` : "No available headline metric", "selected-metric"));
    const comparisons = report.comparisons.filter(item => item.scenario_id === scenario.value &&
      item.kind === selectedMetric[0] && item.metric_key === selectedMetric[1] && (!profile.value || item.profile_id === profile.value));
    const cards = node("div", undefined, "profile-cards");
    for (const item of comparisons) {
      const definition = report.profiles.find(entry => entry.id === item.profile_id);
      const card = node("article", undefined, "profile-card");
      const isBaseline = item.profile_id === report.baseline_profile_id;
      card.append(node("div", isBaseline ? "BASELINE" : item.verdict, `verdict ${item.verdict.toLowerCase().replaceAll(" ", "-")}`),
        node("h3", definition?.label ?? item.profile_id),
        node("div", delta(item), "delta"),
        node("p", `Profile ${rate(item)} · Baseline ${rate(item.baseline)}`),
        node("small", `${item.kind === "taxonomy" ? "Trajectory" : "Run"} population ${item.population} · Baseline ${item.baseline?.population ?? 0} · ${item.direction === "higher" ? "higher is better" : item.direction === "lower" ? "lower is better" : "undirected frequency; difference only"}`));
      const allMetrics = report.summaries.find(other => other.scenario_id === scenario.value && other.profile_id === item.profile_id && other.kind === item.kind);
      const scope = item.kind === "taxonomy" ? "taxonomy elements" : item.kind === "imported-gate" ? "gates" : "criteria";
      card.append(node("p", `Across all ${scope}: ${allMetrics?.verdict ?? "Not comparable"}`, "muted"));
      cards.append(card);
    }
    summary.append(cards);
    if (!comparisons.length) summary.append(node("p", "No imported criterion/gate records. Taxonomy comparisons are shown below.", "empty-state"));
    await chart(summary, comparisons.filter(item => item.delta_pp !== null).map(item => ({
      ...item, profile: report.profiles.find(entry => entry.id === item.profile_id)?.label ?? item.profile_id,
      annotation: `${delta(item)} · ${item.verdict}`,
    })), { x: "delta_pp", label: "profile", title: selectedDefinition?.kind === "taxonomy" ? "Baseline-relative behavior prevalence delta" : "Baseline-relative pass-rate delta", zero: true });
    if (current !== generation) return;
    const outcomeLabel = selectedDefinition?.kind === "taxonomy" ? "observed" : "pass";
    summary.append(table(["Profile", "Metric", `Profile ${outcomeLabel} / assessed`, `Baseline ${outcomeLabel} / assessed`, "Population (profile / baseline)", "Delta", "Verdict"],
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

    const behaviors = section("behavior", "03 / Behaviors & compatible cohorts", "Prevalence = observed / (observed + negative). Missing and non-positive states remain available in coverage and evidence. Undirected frequencies are differences, never lift.");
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

    const sources = section("sources", "04 / Source attribution", "Attribution is derived only from validated taxonomy occurrence evidence and normalized available_sources, not legacy AI conclusions.");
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

    const evidence = section("evidence", "05 / Contributing records & readable evidence", "Choose any trajectory to inspect original normalized steps, complete assessment envelopes, non-positive states and separately typed legacy verdicts.");
    const picker = node("select");
    picker.setAttribute("aria-label", "Evidence trajectory");
    for (const member of members) {
      const option = node("option", `${member.run.profile.label} / ${member.run.id} / ${member.id}`);
      option.value = member.id;
      picker.append(option);
    }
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
    picker.addEventListener("change", showEvidence);
    showEvidence();
    evidence.append(table(["Packaged member", "Run", "Profile", "Input state", "Evaluation records"], members.map(member => [
      member.id, member.run.id, member.run.profile.label, member.input_state,
      report.evaluations.filter(record => record.member_id === member.id).map(record => record.id).join(", ") || "Missing",
    ]), "Complete filtered manifest (no sampling)"));
    const methodology = section("methodology", "06 / Methodology, definitions & provenance", "Phase 1 is a complete deterministic product. No report-generation AI, credentials, reevaluation or narrative dependency.");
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
    void render().catch(error => {
      content.replaceChildren(node("p", `Report render failed: ${error.message}`, "notice"));
    });
  }
  for (const input of [scenario, profile, behavior, metric]) input.addEventListener("change", refresh);
  await render();
  return () => { ++generation; for (const view of views) view.finalize(); };
}
