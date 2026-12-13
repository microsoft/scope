// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { aggregateReportProfiles, completionByTurn, integratedCompletionLift, completionSeriesStyles, deriveOutputTurns, deriveOutputSteps, outputTurnsSpec, outputStepsSpec, outputStepsBagplots, deriveContextBalance, deriveTurnsMetric, compactMetric, exactMetric, measurementCoverage, comparisonGroups, comparisonSelection, distributionDomain, inlineDistributions, metricIdentity, reportProfilePresentation, componentVersions, findingExplanation, findingVerdict, evidenceRoleLabel, safeEvidenceUrl } from "./comparison.js";

const environments = new WeakMap();

/** Mount-local host services are trusted code, never fields in the report artifact. */
export function configureReportSurface(surface, environment) {
  environments.set(surface, environment);
}

/** Text-only DOM construction: report strings never become HTML or executable cells. */
function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  if (tag === "pre") element.tabIndex = 0;
  return element;
}

/** Friendly recorded names are display-only; product membership still uses configuration. */
function productSurfaceLabel(profile) {
  const originals = Array.isArray(profile?.metadata?.source_profiles) ? profile.metadata.source_profiles : [profile];
  const named = originals.find(original => typeof original?.metadata?.name === "string" && original.metadata.name.trim());
  return named?.metadata.name ?? profile?.label ?? "Missing baseline profile";
}

/** Direction is explicit text; resource use and undirected counts are not quality scores. */
function chartDirection(direction, explanation) {
  const labels = {
    higher: "↑ Higher is better",
    "upper-left": "↖ Higher and further left is better",
    lower: "↓ Lower is better",
    undirected: "No preferred direction",
    mixed: "Direction varies by behavior",
    contextual: "Direction depends on context",
  };
  const hint = node("p", undefined, "chart-direction muted");
  hint.dataset.direction = direction;
  hint.append(node("strong", labels[direction]));
  if (explanation) hint.append(document.createTextNode(` · ${explanation}`));
  return hint;
}

/** Analysis is already validated data. Render plain text, never compile its Markdown. */
function renderAnalysis(section, report, navigate) {
  const analysis = report.analysis;
  if (!analysis) return;
  const insights = section("analysis", "Analysis & insights",
    "AI synthesis of the full frozen report. Chart filters do not recompute this narrative. Facts are software-computed; examples and hypotheses are labeled. Citation validity does not prove semantic truth.");
  insights.append(node("p", `Snapshot ${analysis.provenance.input_sha256} · ${analysis.provenance.scope.member_ids.length} trajectory slots · product surfaces pooled across models/harnesses, including baseline. Generated ${analysis.provenance.finished_at}.`, "muted"));
  const surfaceLabel = id => report.analysis_facts?.surfaces.find(surface => surface.id === id)?.label ?? id;
  const sources = (container, references) => {
    for (const reference of references) {
      const detail = node("details", undefined, "analysis-citation");
      detail.append(node("summary", `${reference.receipt_id} · ${reference.dataset}${reference.member_id ? ` / ${reference.member_id}` : ""} · ${reference.pointer || "/"}`));
      detail.addEventListener("toggle", () => {
        if (!detail.open || detail.childElementCount > 1) return;
        const member = reference.dataset === "trajectory" ? report.members.find(member => member.id === reference.member_id) : undefined;
        let value = member ? member.evidence : reference.dataset === "report" ? report : undefined;
        for (const part of reference.pointer.slice(1).split("/").filter(() => reference.pointer !== "")) {
          const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
          value = value && typeof value === "object" && Object.hasOwn(value, key) ? value[key] : undefined;
        }
        detail.append(node("pre", value === undefined ? "Source unavailable; citation must be revalidated." : JSON.stringify(value, null, 2)));
        const target = member ?? (() => {
          const index = /^\/members\/(\d+)(?:\/|$)/.exec(reference.pointer)?.[1];
          return index === undefined ? undefined : report.members[Number(index)];
        })();
        if (target) {
          const button = node("button", "Inspect trajectory in evidence");
          button.type = "button";
          button.addEventListener("click", () => navigate(target));
          detail.append(button);
        }
      });
      container.append(detail);
    }
  };
  for (const insight of analysis.synthesis.insights) {
    const article = node("article", undefined, "analysis-insight");
    article.id = insight.id;
    article.append(node("h3", insight.title), node("p", `${insight.kind} · ${insight.surface_ids.map(surfaceLabel).join(" / ")}`, "muted"),
      node("p", insight.explanation));
    for (const id of insight.fact_ids) {
      const fact = report.analysis_facts?.facts.find(fact => fact.id === id);
      if (fact) article.append(node("p",
        `${fact.id} · ${surfaceLabel(fact.surface_id)} · ${fact.scenario_id} · ${fact.key}: ${fact.value === null ? "Unavailable" : exactMetric(fact.value)} ${fact.unit}. Eligible n=${fact.denominator}/${fact.population} ${fact.grain}s. ${fact.limitation}`, "analysis-fact"));
    }
    sources(article, insight.sources);
    for (const example of insight.counterexamples) {
      const counterexample = node("div");
      counterexample.append(node("strong", "Counterexample"), node("p", example.explanation));
      sources(counterexample, example.sources);
      article.append(counterexample);
    }
    for (const limitation of insight.limitations) article.append(node("p", `Limitation: ${limitation}`, "notice"));
    insights.append(article);
  }
  const improvements = section("improvements", "Product-surface improvements",
    "Proposed changes grounded in recorded friction. Priorities and expected benefits are hypotheses, not measured impact, causal effects or commitments.");
  for (const recommendation of analysis.synthesis.recommendations) {
    const article = node("article", undefined, "analysis-recommendation");
    article.append(node("h3", recommendation.title), node("p", `${surfaceLabel(recommendation.surface_id)} · ${recommendation.priority}`, "muted"),
      node("p", `Recorded friction: ${recommendation.recorded_friction}`),
      node("p", `Proposed change: ${recommendation.proposed_change}`),
      node("p", `Benefit hypothesis: ${recommendation.expected_benefit_hypothesis}`),
      node("p", `Validation exercise: ${recommendation.validation_exercise}`));
    for (const id of recommendation.insight_ids) {
      const button = node("button", `Supporting insight: ${id}`);
      button.type = "button";
      button.addEventListener("click", () => insights.querySelector(`[id="${id}"]`)?.scrollIntoView({ block: "start" }));
      article.append(button);
    }
    sources(article, recommendation.sources);
    improvements.append(article);
  }
}

/** Native MathML keeps equations typeset without remote fonts, scripts or HTML parsing. */
function math(tag, ...children) {
  const element = document.createElementNS("http://www.w3.org/1998/Math/MathML", tag);
  element.append(...children.map(child => typeof child === "string" ? document.createTextNode(child) : child));
  return element;
}

/** Discrete area between original-attempt completion curves, expressed in percentage points. */
function completionLiftFormula() {
  const share = name => math("mrow", math("msub", math("mi", "F"), math("mtext", name)),
    math("mo", "("), math("mi", "k"), math("mo", ")"));
  const formula = math("math", math("mrow",
    math("msub", math("mi", "L"), math("mi", "B")), math("mo", "="),
    math("mfrac", math("mn", "100"), math("mi", "B")), math("mo", "⁢"),
    math("munderover", math("mo", "∑"), math("mrow", math("mi", "k"), math("mo", "="), math("mn", "1")), math("mi", "B")),
    math("mrow", math("mo", "("), share("profile"), math("mo", "−"), share("baseline"), math("mo", ")"))));
  formula.setAttribute("display", "block");
  formula.setAttribute("aria-label", "Integrated Completion Lift in percentage points equals 100 divided by B, times the sum from k equals 1 to B of F profile at k minus F baseline at k.");
  formula.classList.add("completion-lift-formula");
  return formula;
}

/** Define the cumulative share identically wherever the lift equation is explained. */
function completionShareDefinition() {
  const symbol = (name, ...indices) => indices.length
    ? math("msub", math("mi", name), math("mrow", ...indices.flatMap((value, index) =>
      index ? [math("mo", ","), math("mi", value)] : [math("mi", value)])))
    : math("mi", name);
  const population = () => symbol("N", "g");
  const turn = () => symbol("T", "g", "i");
  const share = () => math("mrow", symbol("F", "g"), math("mo", "("), symbol("k"), math("mo", ")"));
  const indicator = () => math("mrow", math("mi", "𝟙"), math("mo", "["),
    turn(), math("mo", "≤"), symbol("k"), math("mo", "]"));
  const paragraph = (...parts) => {
    const element = node("p");
    element.append(...parts);
    return element;
  };
  const formula = math("math", math("mrow",
    share(), math("mo", "="),
    math("mfrac", math("mn", "1"), population()), math("mo", "⁢"),
    math("munderover", math("mo", "∑"), math("mrow", math("mi", "i"), math("mo", "="), math("mn", "1")), population()),
    indicator()));
  formula.setAttribute("display", "block");
  formula.setAttribute("aria-label", "Cumulative completion share F for group g at budget k equals one divided by N g, times the sum over its N g attempts of the indicator that first task-completion turn T g i is at most k.");
  formula.classList.add("completion-lift-formula", "completion-share-formula");
  return [node("strong", "Cumulative completion share"), formula,
    paragraph("For group ", math("math", symbol("g")), " (profile or baseline), ",
      math("math", population()), " is its number of original attempts."),
    paragraph(math("math", turn()), " is the turn when attempt ", math("math", symbol("i")),
      " first completes the task. If no completion is recorded, we use ", math("math", math("mo", "∞")),
      ". Completion means passing the report's main success check."),
    paragraph("The indicator ", math("math", indicator()), " is 1 if that first pass is by budget ",
      math("math", symbol("k")), " and 0 otherwise. ", math("math", share()),
      " is therefore the completed share by ", math("math", symbol("k")),
      ". Known noncompleters remain in ", math("math", population()),
      " and contribute 0; missing/invalid histories are unknown and prevent a numeric lift.")];
}

let tooltipSequence = 0;

/** Shared top-layer help remains visible above table overflow and supports pointer, keyboard and touch. */
function richTooltip(trigger, contents, className = "") {
  const tooltip = node("div", undefined, `report-tooltip ${className}`.trim());
  tooltip.id = `report-tooltip-${++tooltipSequence}`;
  tooltip.setAttribute("popover", "manual");
  tooltip.setAttribute("role", "tooltip");
  tooltip.append(...contents);
  trigger.setAttribute("aria-describedby", tooltip.id);
  let hideTimer;
  const hide = () => {
    clearTimeout(hideTimer);
    if (tooltip.isConnected && tooltip.matches(":popover-open")) tooltip.hidePopover();
  };
  // Bridge the small pointer gap between the trigger and its top-layer popup.
  const scheduleHide = () => { clearTimeout(hideTimer); hideTimer = setTimeout(hide, 150); };
  const show = () => {
    clearTimeout(hideTimer);
    if (!tooltip.isConnected) return;
    for (const other of trigger.closest(".taxonome-report").querySelectorAll(".report-tooltip:popover-open")) {
      if (other !== tooltip) other.hidePopover();
    }
    tooltip.showPopover();
    const anchor = trigger.getBoundingClientRect();
    const bounds = tooltip.getBoundingClientRect();
    tooltip.style.left = `${Math.max(12, Math.min(anchor.left, innerWidth - bounds.width - 12))}px`;
    const top = anchor.bottom + 8 + bounds.height <= innerHeight - 12
      ? anchor.bottom + 8 : anchor.top - bounds.height - 8;
    tooltip.style.top = `${Math.max(12, top)}px`;
  };
  trigger.addEventListener("mouseenter", show);
  trigger.addEventListener("focus", show);
  trigger.addEventListener("click", show);
  trigger.addEventListener("blur", hide);
  trigger.addEventListener("mouseleave", event => {
    if (!tooltip.contains(event.relatedTarget) && trigger !== document.activeElement) scheduleHide();
  });
  tooltip.addEventListener("mouseenter", () => clearTimeout(hideTimer));
  tooltip.addEventListener("mouseleave", event => {
    if (!trigger.contains(event.relatedTarget) && trigger !== document.activeElement) scheduleHide();
  });
  trigger.addEventListener("keydown", event => { if (event.key === "Escape") hide(); });
  return tooltip;
}

/** Accessible equivalents remain usable without chart interactions or color perception. */
function table(headers, rows, caption, profiles = [], rowHeaders = false) {
  const wrapper = node("div", undefined, "table-scroll");
  wrapper.tabIndex = 0;
  wrapper.setAttribute("role", "region");
  wrapper.setAttribute("aria-label", caption);
  const element = node("table");
  element.append(node("caption", caption));
  const head = node("thead");
  const header = node("tr");
  for (const label of headers) {
    const th = node("th", typeof label === "string" ? label : undefined);
    if (typeof label !== "string") {
      const trigger = node("button", label.label, "column-help-trigger");
      trigger.type = "button";
      th.setAttribute("aria-label", label.label);
      th.append(trigger, richTooltip(trigger, label.tooltip(), "column-help-tooltip"));
    }
    th.scope = "col";
    header.append(th);
  }
  head.append(header);
  let body = node("tbody");
  element.append(head, body);
  let groupKey;
  for (const [index, row] of rows.entries()) {
    const profile = profiles[index];
    if (profile?.group && groupKey !== profile.group.key) {
      if (body.children.length) {
        body = node("tbody");
        element.append(body);
      }
      groupKey = profile.group.key;
      body.dataset.profileGroup = groupKey;
      const heading = node("tr", undefined, "profile-group-heading");
      const label = node("th", `${profile.group.title} · separate variant measurements`);
      label.colSpan = headers.length;
      label.scope = "rowgroup";
      heading.append(label);
      body.append(heading);
    }
    const tr = node("tr");
    if (profile) tr.dataset.profileId = profile.id;
    for (const [column, value] of row.entries()) {
      const td = node(rowHeaders && column === 0 ? "th" : "td");
      if (rowHeaders && column === 0) td.scope = "row";
      td.append(value instanceof Node ? value : document.createTextNode(String(value ?? "—")));
      tr.append(td);
    }
    body.append(tr);
  }
  wrapper.append(element);
  return wrapper;
}

/** Trusted SVG attributes contain only fixed geometry and validated numeric projections. */
function svgNode(tag, attributes) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
  return element;
}

/** Compact visible measurements retain exact values and units for hover/assistive text. */
function metricValue(value, unit = "") {
  const label = node("span", value === undefined ? "—" : compactMetric(value));
  if (value !== undefined) {
    label.title = `${exactMetric(value)}${unit ? ` ${unit}` : ""}`;
    label.setAttribute("aria-label", label.title);
  }
  return label;
}

/** Retained evidence is text/fields, never executable HTML or a serialized envelope. */
function readableEvidence(value) {
  if (typeof value !== "object" || value === null) return node("pre", value === undefined ? "Not recorded" : String(value));
  const container = node("div", undefined, "readable-fields");
  if (typeof value.function_name === "string") container.append(node("h5", `Tool: ${value.function_name}`));
  if (Array.isArray(value)) {
    const list = node("ol");
    for (const item of value) {
      const entry = node("li");
      entry.append(readableEvidence(item));
      list.append(entry);
    }
    container.append(list);
  } else {
    const fields = node("dl");
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined || key === "function_name") continue;
      const description = node("dd");
      description.append(readableEvidence(item));
      fields.append(node("dt", key.replaceAll("_", " ")), description);
    }
    container.append(fields);
  }
  return container;
}

/** Bound the first view, not the retained source; full text is available on an explicit action. */
function evidenceExcerpt(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "Not recorded";
  const container = node("div", undefined, "source-excerpt");
  container.append(node("pre", text.slice(0, 1600), "source-text"));
  if (text.length > 1600) {
    container.append(node("small", `Excerpt · first 1,600 of ${exactMetric(text.length)} characters. Nothing is removed from the source.`, "muted"));
    const full = node("details");
    full.append(node("summary", "Expand full content"));
    full.addEventListener("toggle", () => {
      if (full.open && full.childElementCount === 1) full.append(node("pre", text, "source-text"));
    });
    container.append(full);
  }
  return container;
}

/** Present common native tool/message shapes as recorded fields, never generated trace summaries. */
function sourceEvidence(value) {
  const container = node("div", undefined, "source-content");
  if (typeof value === "string" && /^\s*[\[{]/.test(value)) {
    let decoded;
    try { decoded = JSON.parse(value); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    if (decoded !== null && typeof decoded === "object") {
      container.append(sourceEvidence(decoded));
      const original = node("details");
      original.append(node("summary", "Original returned text"));
      original.addEventListener("toggle", () => {
        if (original.open && original.childElementCount === 1) original.append(evidenceExcerpt(value));
      });
      container.append(original);
      return container;
    }
  }
  if (typeof value !== "object" || value === null) {
    container.append(evidenceExcerpt(value));
    return container;
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.slice(0, 3).entries()) {
      const entry = node("div", undefined, "source-item");
      if (value.length > 1) entry.append(node("h6", `Recorded item ${index + 1}`));
      entry.append(sourceEvidence(item));
      container.append(entry);
    }
    if (value.length > 3) {
      const rest = node("details");
      rest.append(node("summary", `Show all ${value.length} recorded items`));
      rest.addEventListener("toggle", () => {
        if (rest.open && rest.childElementCount === 1) {
          for (const item of value) rest.append(sourceEvidence(item));
        }
      });
      container.append(rest);
    }
    return container;
  }
  if (typeof value.function_name === "string") container.append(node("h5", `Tool: ${value.function_name}`));
  if (typeof value.title === "string") container.append(node("h5", `${value.number ? `#${value.number} · ` : ""}${value.title}`));
  const url = safeEvidenceUrl(value.html_url ?? value.url);
  if (url) {
    const link = node("a", "Open recorded source");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    container.append(link);
  }
  const fields = ["message", "text", "body", "content", "arguments", "command", "description", "tool_calls", "observation", "results", "stdout", "stderr"];
  let visible = false;
  for (const field of fields) {
    if (value[field] === undefined) continue;
    visible = true;
    container.append(node("h6", field.replaceAll("_", " ")),
      ["tool_calls", "content", "observation", "results", "arguments"].includes(field)
        ? sourceEvidence(value[field]) : evidenceExcerpt(value[field]));
  }
  if (!visible && typeof value.function_name !== "string" && typeof value.title !== "string") {
    container.append(evidenceExcerpt(value));
  }
  const raw = node("details", undefined, "source-raw");
  raw.append(node("summary", "Exact source JSON · all recorded fields"));
  raw.addEventListener("toggle", () => {
    if (raw.open && raw.childElementCount === 1) raw.append(node("pre", JSON.stringify(value, null, 2)));
  });
  container.append(raw);
  return container;
}

/** A semantic count table is also the heatmap: color never substitutes for count or provenance. */
function contextBalanceView(balance, source, profileLabel) {
  const container = node("div", undefined, "context-balance");
  container.id = "context-balance";
  container.dataset.scenarioId = balance.scenario.id;
  container.dataset.attemptCount = balance.total;
  const limitations = node("details", undefined, "context-source-notes");
  limitations.append(node("summary", "Context sources, missing fields and model-string differences"));
  container.append(node("h3", "Execution-context balance"),
    node("p", `${balance.scenario.label} · ${balance.total} distinct coding attempts, including failed attempts and missing trajectories/evaluations. Columns are chosen product configurations; rows are observed context combinations, not product capabilities.`),
    node("p", `Compare counts across product columns within each row. Shading uses one count scale from 0 to ${balance.maximum}. No target context mix is supplied: representativeness is not assessed. Zero means 0 recorded attempts; availability/feasibility is not established.`, "muted"),
    node("p", "Configured context is profile-scoped, with native agent observations kept separately. Unrecorded values stay unknown.", "muted"));
  limitations.append(
    node("p", "Configured context is profile-scoped, not independently observed per attempt. Native agent metadata is retained separately and can distinguish rows. Missing fields remain unknown; an unknown row does not establish matching executions. Native step model/effort observations are available in attempt details, not inferred primary/subagent configuration or aliases.", "notice"));
  const nativeDifferences = balance.attempts.filter(attempt => {
    const model = attempt.context.value?.model;
    return typeof model === "string" && attempt.native_agents.some(agent =>
      agent.values.model_name && agent.values.model_name !== model);
  });
  const stepDifferences = balance.attempts.filter(attempt => {
    const models = new Set([attempt.context.value?.model,
      ...attempt.native_agents.map(agent => agent.values.model_name)].filter(value => typeof value === "string"));
    return models.size && attempt.step_observations.some(observation =>
      observation.values.model_name && !models.has(observation.values.model_name));
  });
  if (nativeDifferences.length || stepDifferences.length) limitations.append(node("p",
    `Recorded model-string differences: profile versus native agent in ${nativeDifferences.length}/${balance.total} attempts; additional/different native step strings in ${stepDifferences.length}/${balance.total}. These are source differences, not proof of distinct models: aliases and step roles are unresolved. Inspect original attempt sources in the count cells.`, "notice"));
  const attempts = new Map(balance.attempts.map(attempt => [attempt.id, attempt]));
  const headers = ["Observed execution context", ...balance.columns.map(column => {
    const header = node("details");
    header.dataset.productId = column.id;
    header.dataset.profileIds = JSON.stringify(column.profile_ids);
    const label = [...new Set(column.profile_ids.map(profileLabel))].join(" / ");
    header.append(node("summary", `${column.contains_baseline ? "Baseline · " : ""}${label}`),
      readableEvidence({ product_configuration: column.configuration ?? "Not recorded",
        original_profiles: column.profile_ids.map(id => ({ id, label: source.profiles.find(profile => profile.id === id)?.label })),
        ...(column.contains_baseline ? { original_baseline_pin: source.baseline_profile_id } : {}) }));
    return header;
  })];
  const rows = balance.rows.map(row => {
    const context = node("details");
    const fields = row.profile_context && typeof row.profile_context === "object" ? row.profile_context : {};
    const label = ["harness", "workerType", "agentVersion", "model", "reasoningEffort"].flatMap(key =>
      typeof fields[key] === "string" ? [`${key}: ${fields[key]}`] : []).join(" · ");
    const nativeModels = [...new Set(row.native_agents.map(agent => agent.model_name).filter(Boolean))];
    context.append(node("summary", `${row.id} · ${label || "Recorded context unavailable"}${nativeModels.length ? ` · native model: ${nativeModels.join(" / ")}` : " · native agent context not recorded"}`),
      node("p", "Profile and native values are shown side by side, without precedence overwrites. Different strings may be aliases or conflicts; equivalence is not inferred. Separate model revision, effort, instructions and harness version are unknown wherever not recorded.", "muted"),
      readableEvidence({ profile_scoped_context: row.profile_context,
        native_agent_observations: row.native_agents.length ? row.native_agents : "Not recorded" }));
    return [context, ...row.cells.map(cell => {
      const detail = node(cell.count ? "details" : "span", cell.count ? undefined : "0", "balance-cell-content");
      detail.dataset.attemptCount = cell.count;
      detail.dataset.productId = cell.column_id;
      detail.dataset.contextId = row.id;
      detail.style.setProperty("--balance-intensity", `${cell.count ? 6 + 22 * cell.count / balance.maximum : 0}%`);
      if (!cell.count) {
        detail.title = "0 recorded attempts; availability/feasibility not established";
        detail.setAttribute("aria-label", detail.title);
        return detail;
      }
      const summary = node("summary", String(cell.count));
      summary.setAttribute("aria-label", `${cell.count} recorded attempts; inspect original membership and context sources`);
      detail.append(summary);
      for (const id of cell.attempt_ids) {
        const attempt = attempts.get(id);
        if (!attempt) throw new Error(`Missing context balance attempt ${id}`);
        const inspection = node("details", undefined, "balance-attempt");
        inspection.dataset.attemptId = id;
        inspection.append(node("summary", `${id} · ${attempt.status} · ${attempt.profile_id}`));
        let populated = false;
        inspection.addEventListener("toggle", () => {
          if (!inspection.open || populated) return;
          populated = true;
          inspection.append(readableEvidence({ original_attempt_id: id, original_profile_id: attempt.profile_id,
            scenario_id: attempt.scenario_id, imported_status: attempt.status, original_member_ids: attempt.member_ids,
            missing_trajectory_ids: attempt.missing_trajectory_ids, profile_context_source: attempt.context,
            native_agent_observations: attempt.native_agents.length ? attempt.native_agents : "Not recorded",
            native_step_observations: attempt.step_observations.length ? attempt.step_observations : "Not recorded",
            source_note: "Step model/effort strings are native observations; primary/subagent role and string equivalence are not inferred." }));
        });
        detail.append(inspection);
      }
      return detail;
    })];
  });
  const matrix = table(headers.map(() => ""), rows,
    `Recorded attempt counts by execution context and product configuration · ${balance.scenario.label}`, [], true);
  matrix.classList.add("balance-matrix");
  matrix.querySelectorAll("thead th").forEach((header, index) => {
    header.replaceChildren(headers[index] instanceof Node ? headers[index] : document.createTextNode(headers[index]));
  });
  container.append(chartDirection("undirected", "Counts show the observed execution mix, not a preferred target."), matrix);
  container.append(node("p", "Scroll horizontally for all product columns. Enter opens context, product and attempt source details.", "table-scroll-hint muted"), limitations);
  if (!balance.total) container.append(node("p", "No recorded attempts in the selected scenario/profile cohort.", "muted"));
  return container;
}

/** Discrete first-pass curves retain fixed attempt denominators and observed/configured support. */
function completionCurveView(curve, profileLabel, baselineId, gate, styles) {
  const block = node("article", undefined, "completion-curve");
  block.id = "completion-by-turn";
  block.dataset.horizon = curve.horizon;
  const assumptions = node("details", undefined, "completion-curve-details");
  assumptions.append(node("summary", "Coverage, turn budgets & interpretation"),
    node("p", `Cumulative first overall ${gate?.metric_key ?? "headline"} gate passes by integer turn budget, not sustained passing at every later iteration. Unlike the violin, this denominator includes known noncompleters. Unlike the final completion rate, this shows when completion was reached.`, "muted"));
  block.append(node("h3", "Completion by turn"),
    node("p", `${curve.known}/${curve.population} attempts have known histories; ${curve.unknown} unknown.${curve.unknown
      ? " Missing, invalid or conflicting histories are excluded, not counted as failures or successes. These are known-history shares, not all-submission estimates."
      : " Fixed denominators include known noncompleters."}`, curve.unknown ? "notice" : "muted"));
  if (curve.horizon) assumptions.append(node("p",
    `Shared plotted turn budgets: 1–${curve.horizon} (${curve.horizon_basis}${curve.restricted_by_open_history ? "; limited by a nonterminal or unconfirmed no-pass history" : ""}). ${curve.configured_budgets.length ? `Recorded configured limits: ${curve.configured_budgets.join(", ")} iterations. ` : "No configured limits inferred. "}All curves use this same support and fixed denominators. A confirmed finished failure stays a noncompletion of that recorded attempt; no extra executed turns, hypothetical continuation or completion time is invented. This is not a Kaplan–Meier estimate.`, "muted"));
  assumptions.append(table(["Product configuration", "Known / selected attempts", "Unknown", "Missing history", "Invalid / budget conflict",
    "Confirmed terminal failures", "Other observed noncompleters"], curve.series.map(series => [
    `${series.profile_id === baselineId ? "Baseline/reference · " : ""}${profileLabel(series.profile_id)}`,
    `${series.denominator} / ${series.population}`, series.unknown, series.missing, series.invalid,
    series.terminal_failures, series.observed_noncompleters,
  ]), "Completion-curve coverage · fixed original-attempt denominators"));
  const plotted = curve.series.filter(series => series.points.length);
  if (!plotted.length) {
    block.append(node("p", "Completion-by-turn curve unavailable: no supported overall gate histories in this selection. Missing histories are not zero completion.", "notice"), assumptions);
    return block;
  }
  const target = node("div", undefined, "completion-plot");
  target.tabIndex = 0;
  target.setAttribute("role", "region");
  target.setAttribute("aria-label", "Completion-by-turn curves; scroll horizontally for the full integer-budget axis. Exact counts and source membership follow in the data table.");
  const width = 720, height = 340, left = 64, right = 688, top = 24, bottom = 276;
  const x = turn => curve.horizon === 1 ? (left + right) / 2 : left + (turn - 1) / (curve.horizon - 1) * (right - left);
  const y = rate => bottom - rate * (bottom - top);
  const svg = svgNode("svg", { width, height, viewBox: `0 0 ${width} ${height}`, role: "img",
    "aria-label": `Cumulative first-pass share at turn budgets 1 through ${curve.horizon}. ${curve.known} known histories of ${curve.population} selected attempts. Fixed denominators; exact counts in accompanying table.` });
  const title = svgNode("title", {});
  title.textContent = `Completion by turn · ${curve.horizon_basis} · no paired, causal or statistical significance claim`;
  svg.append(title);
  for (const tick of [0, 0.25, 0.5, 0.75, 1]) {
    const text = svgNode("text", { x: left - 12, y: y(tick) + 4, "text-anchor": "end", class: "completion-axis-label" });
    text.textContent = `${tick * 100}%`;
    svg.append(svgNode("line", { x1: left, x2: right, y1: y(tick), y2: y(tick), class: "completion-gridline" }), text);
  }
  const stride = Math.max(1, Math.ceil(curve.horizon / 12));
  for (let turn = 1; turn <= curve.horizon; turn++) {
    if (turn !== 1 && turn !== curve.horizon && turn % stride !== 0) continue;
    const text = svgNode("text", { x: x(turn), y: bottom + 22, "text-anchor": "middle", class: "completion-turn-tick" });
    text.textContent = String(turn);
    svg.append(text);
  }
  const axisTitle = svgNode("text", { x: (left + right) / 2, y: height - 14, "text-anchor": "middle" });
  axisTitle.textContent = "Turn budget (coding/evaluation iterations)";
  const yTitle = svgNode("text", { x: left, y: 14 });
  yTitle.textContent = "Cumulative completed share (%)";
  svg.append(axisTitle, yTitle);
  const legend = node("ul", undefined, "completion-legend");
  for (const [index, series] of plotted.entries()) {
    const label = `${series.profile_id === baselineId ? "Baseline/reference · " : ""}${profileLabel(series.profile_id)}`;
    const style = styles.get(series.profile_id);
    if (!style) throw new Error(`Missing completion-curve configuration style ${series.profile_id}`);
    const attributes = { class: "completion-series", "stroke-dasharray": style.dash,
      style: `--completion-color: ${style.color}` };
    const d = series.points.map((point, position) => position === 0 ? `M${x(point.turn)},${y(point.rate)}`
      : `H${x(point.turn)}V${y(point.rate)}`).join("");
    const path = svgNode("path", { ...attributes, d, "data-profile-id": series.profile_id,
      "data-product-family": style.family_key });
    svg.append(path);
    for (const point of series.points) {
      const description = `${label}; turn ${point.turn}: ${point.completed}/${point.denominator} (${exactMetric(100 * point.rate)}%); selected population ${point.population}; ${series.unknown} unknown excluded.`;
      const dot = svgNode("circle", { cx: x(point.turn), cy: y(point.rate), r: 3 + index % 2, tabindex: 0,
        class: "completion-point", style: `--completion-color: ${style.color}`,
        "data-profile-id": series.profile_id, "data-turn": point.turn,
        "data-completed": point.completed, "data-denominator": point.denominator,
        "aria-label": description });
      const tooltip = svgNode("title", {});
      tooltip.textContent = description;
      dot.append(tooltip);
      svg.append(dot);
    }
    const item = node("li");
    const swatch = svgNode("svg", { width: 48, height: 16, "aria-hidden": "true" });
    swatch.append(svgNode("line", { ...attributes, x1: 0, x2: 48, y1: 8, y2: 8 }));
    item.append(swatch, node("span", `${label} · n=${series.denominator}/${series.population}`));
    legend.append(item);
  }
  target.append(svg);
  block.append(chartDirection("upper-left", "More completed attempts at the same turn budget, or the same completed share in fewer turns."),
    target, legend, assumptions);
  assumptions.append(node("p",
    "Colors identify product configurations, not Lift/Drag verdicts. Lines stay solid while distinct palette colors are available; dash patterns distinguish reused colors only after the palette is exhausted. Labels and exact counts remain authoritative.", "muted"));
  const data = node("details");
  data.append(node("summary", "Exact completion counts and contributing attempts"));
  data.append(table(["Product configuration", "Turn budget", "Completed / known attempts", "Selected population",
    "Cumulative share", "Contributing attempt IDs"], plotted.flatMap(series => series.points.map(point => {
    const membership = node("details");
    membership.append(node("summary", `${point.completed} completed / ${point.denominator} denominator attempts`),
      readableEvidence({ completed_attempt_ids: point.completed_ids, denominator_attempt_ids: series.denominator_ids }));
    const share = node("span", `${compactMetric(100 * point.rate)}%`);
    share.title = `${exactMetric(100 * point.rate)}% (${point.completed}/${point.denominator})`;
    share.setAttribute("aria-label", share.title);
    return [profileLabel(series.profile_id), point.turn, `${point.completed} / ${point.denominator}`,
      point.population, share, membership];
  })), "Cumulative completion by turn · exact counts, fixed denominators and original attempt membership"));
  const sources = node("details");
  sources.append(node("summary", "Attempt support, terminal status and configured-budget sources"));
  for (const attempt of curve.attempts) {
    const detail = node("details");
    detail.append(node("summary", `${attempt.run_id} · ${attempt.state}${attempt.terminal_failure ? " · confirmed terminal failure" : ""}`),
      readableEvidence({ original_profile_id: attempt.original_profile_id, member_ids: attempt.member_ids,
        completion_turn: attempt.value ?? "Not observed", observed_through: attempt.observed_through ?? "Unknown",
        gate_history_path: attempt.source_path, first_pass_path: attempt.first_pass_source_path ?? "Not observed",
        configured_budget: attempt.configured_budget ?? "Not recorded", budget_source_path: attempt.budget_source_path ?? "Not recorded",
        original_attempt_source_path: attempt.snapshot_path ?? "Not recorded",
        terminal_source: attempt.terminal_source ?? "Not established", known_for_curve: attempt.known,
        budget_conflict: attempt.budget_conflict, reason: attempt.reason, support_note: attempt.note }));
    sources.append(detail);
  }
  data.append(sources);
  block.append(data);
  return block;
}

/** Compact geometry reuses the JSON's summaries and retains a readable median/count. */
function inlineMetricCell(model, profileId, definition) {
  const projected = model.profiles.get(profileId);
  if (!projected) return node("span", "No recorded metric summary", "muted");
  const { summary, mode, positions, dots } = projected;
  const cell = node("div", undefined, "inline-distribution");
  cell.dataset.inlineMetric = definition.id;
  cell.dataset.profileId = profileId;
  cell.dataset.mode = mode;
  if (model.domain) [cell.dataset.domainMin, cell.dataset.domainMax] = model.domain.map(String);
  if (mode !== "unavailable") {
    const description = `${definition.label}, ${definition.unit}; n=${summary.n}/${summary.population}. Minimum ${summary.min}; Q1 ${summary.q1}; median ${summary.median}; Q3 ${summary.q3}; maximum ${summary.max}. Observed 1.5-IQR whiskers ${summary.whisker_low} to ${summary.whisker_high}; ${summary.outlier_sample_ids.length} tail samples. Shared full-range linear scale ${model.domain[0]} to ${model.domain[1]}. ${mode === "constant" ? "All recorded values are equal." : summary.n < 3 ? "Actual observations, not an IQR box." : "Box is Q1 to Q3; vertical stroke is the median."}${summary.partial ? ` ${summary.partial} partial attempts excluded from this complete-token distribution.` : ""}`;
    const accessibleDescription = description + (definition.unit === "iterations"
      ? " Observed completions only. Nonpassing attempts have no completion turn and are excluded, not assigned zero or their stopping turn." : "");
    const svg = svgNode("svg", { viewBox: "0 0 144 24", width: 144, height: 24, role: "img", "aria-label": accessibleDescription });
    if (mode === "box") {
      svg.append(svgNode("line", { x1: positions.low, x2: positions.high, y1: 12, y2: 12, class: "inline-whisker" }),
        ...[positions.low, positions.high].map(x => svgNode("line", { x1: x, x2: x, y1: 8, y2: 16, class: "inline-whisker" })),
        svgNode("rect", { x: positions.q1, y: 7, width: positions.q3 - positions.q1, height: 10, class: "inline-box" }),
        svgNode("line", { x1: positions.median, x2: positions.median, y1: 5, y2: 19, class: "inline-median" }));
    } else if (mode === "sparse") {
      svg.append(svgNode("line", { x1: positions.min, x2: positions.max, y1: 12, y2: 12, class: "inline-range" }));
    } else if (mode === "constant") {
      svg.append(svgNode("line", { x1: positions.median, x2: positions.median, y1: 6, y2: 18, class: "inline-constant" }));
    }
    for (const point of dots) {
      const circle = svgNode("circle", { cx: point.x, cy: point.y, r: point.radius,
        class: mode === "box" ? "inline-dot inline-tail" : "inline-dot", "data-sample-id": point.id });
      svg.append(circle);
    }
    cell.append(svg);
  }
  const label = node("span", summary.n
    ? `${compactMetric(summary.median)}${definition.unit === "seconds" ? " s" : definition.unit === "iterations" ? " turns" : ""}` : "—", "inline-metric-label");
  const incomplete = measurementCoverage(summary, definition.unit);
  if (incomplete) {
    const coverage = node("details", undefined, "measurement-coverage");
    const summaryLabel = node("summary", incomplete.label);
    summaryLabel.setAttribute("aria-label", incomplete.explanation);
    coverage.append(summaryLabel, node("span", incomplete.explanation, "coverage-explanation"));
    label.append(coverage);
  }
  cell.append(label);
  return cell;
}

function rate(measure) {
  return measure && measure.denominator
    ? `${measure.numerator}/${measure.denominator} (${compactMetric(100 * measure.numerator / measure.denominator)}%)`
    : `Not assessed (0/${measure?.population ?? 0})`;
}

function delta(measure) {
  return measure.delta_pp === null ? "—" : `${measure.delta_pp > 0 ? "+" : ""}${measure.delta_pp.toFixed(1)} pp`;
}

/** Native Vega receives canonical Scope colors, without CSS-variable expressions. */
function themeColor(name, root = document.documentElement) {
  const value = getComputedStyle(root).getPropertyValue(name).trim();
  if (!value) throw new Error(`Missing Scope theme token ${name}; rebuild the report assets`);
  return name.startsWith("--status-") ? value : `hsl(${value.split(/\s+/).join(", ")})`;
}

/** Small trusted Vega grammar; all report content enters only data.values. */
function barSpec(rows, { x, label, title, zero = false, width = 620, domain, themeRoot = document.body }) {
  const color = name => themeColor(name, themeRoot);
  const annotationWidth = Math.max(140, ...rows.map(row => String(row.annotation ?? "").length * 7 + 16));
  return {
    $schema: "https://vega.github.io/schema/vega/v6.json",
    description: title, width, height: Math.max(100, rows.length * 36),
    padding: { left: 8, right: annotationWidth, top: 8, bottom: 8 },
    autosize: { type: "fit", contains: "padding" },
    data: [{ name: "rows", values: rows.map((row, index) => ({ ...row, row_index: index, row_label: row[label] })) }],
    signals: [{ name: "selected", value: null, on: [{ events: "rect:click", update: "datum" }] }],
    scales: [
      { name: "x", type: "linear", domain: domain ?? (zero ? [-100, 100] : { data: "rows", field: x }), range: "width", zero: true, nice: true },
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
      font: getComputedStyle(themeRoot).fontFamily,
      axis: {
        labelColor: color("--muted-foreground"),
        titleColor: color("--foreground"),
        gridColor: color("--border"),
      },
    },
  };
}

/** Native Vega violins with every run dot, an IQR box, observed whiskers and median. */
function violinSpec(summaries, samples, definition, width, domainSummaries, themeRoot, styles, compact) {
  const color = name => themeColor(name, themeRoot);
  const font = getComputedStyle(themeRoot).fontFamily;
  const measure = document.createElement("canvas").getContext("2d");
  if (!measure) throw new Error("Run metric charts require browser text measurement support");
  measure.font = `12px ${font}`;
  const largestTick = compactMetric(Math.max(...domainSummaries.map(row => row.max)) * 1.2);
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
  const rows = summaries.map((summary, index) => {
    const style = styles.get(summary.profile_id);
    if (!style) throw new Error(`Missing distribution configuration style ${summary.profile_id}`);
    return {
      ...summary, profile_index: index, profile_color: color(style.color_token),
      axis_label: [...wrapLabel(summary.short_label ?? summary.profile_label), `n=${summary.n}`],
      annotation: summary.median === undefined ? "" : `${compactMetric(summary.median)}${definition.unit === "seconds" ? " s" : ""}`,
    };
  });
  const stats = rows.filter(row => row.n > 0);
  const points = samples.filter(sample => sample.state === "available").map(sample => {
    const summary = rows.find(row => row.profile_id === sample.profile_id);
    const index = summary.valid_sample_ids.indexOf(sample.id);
    return { ...sample, profile_index: summary.profile_index, profile_color: summary.profile_color,
      offset: summary.n === 1 ? 0 : (index / (summary.n - 1) - 0.5) * 0.45 };
  });
  const density = rows.flatMap(row => {
    const peak = Math.max(0, ...row.density.map(point => point.density));
    return row.density.map(point => ({ ...point, profile_index: row.profile_index, profile_color: row.profile_color,
      relative_width: point.density / peak }));
  });
  // Facets share the selected population's original full and central axis windows.
  const min = Math.min(...domainSummaries.map(row => row.min));
  const max = Math.max(...domainSummaries.map(row => row.max));
  const centralMin = Math.min(...domainSummaries.map(row => row.whisker_low));
  const centralMax = Math.max(...domainSummaries.map(row => row.whisker_high));
  return {
    $schema: "https://vega.github.io/schema/vega/v6.json",
    description: `${definition.label} by profile; all valid run samples, IQR box, median and 1.5 IQR whiskers.`,
    width: plotWidth, height: compact ? 240 : 380,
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
      { name: "value_ticks", value: [] },
      { name: "value_labels", value: {} },
      { name: "full_domain", value: distributionDomain(min, max) },
      { name: "central_domain", value: distributionDomain(centralMin, centralMax) },
    ],
    scales: [
      { name: "profile", type: "band", domain: { data: "summaries", field: "profile_index" }, range: "width", padding: 0.15 },
      { name: "value", type: "linear", domain: { signal: "central_range ? central_domain : full_domain" }, range: "height", zero: false, nice: false },
    ],
    axes: [
      { orient: "left", scale: "value", title: definition.unit, grid: true, values: { signal: "value_ticks" }, encode: { labels: { update: {
        text: { signal: "value_labels[datum.value]" },
        tooltip: { signal: `datum.value + ${JSON.stringify(` ${definition.unit}`)}` },
      } } } },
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
            fill: { field: "profile_color" }, fillOpacity: { value: 0.08 }, stroke: { field: "profile_color" },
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
        fill: { field: "profile_color" }, stroke: { value: color("--card") }, strokeWidth: { value: 0.75 },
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
export async function renderReport(surface, sourceReport, vega, presentation = {}) {
  const report = sourceReport;
  const environment = environments.get(surface);
  const color = name => themeColor(name, surface);
  // Framework's default shell omits language and restricts zoom; fix both
  // without hiding the SVG's descriptive label or its adjacent data tables.
  if (!environment?.embedded) {
    document.documentElement.lang ||= "en";
    const viewport = document.querySelector('meta[name="viewport"]');
    if (viewport) viewport.content = "width=device-width, initial-scale=1";
  }
  surface.className = "taxonome-report";
  const views = [];
  const heading = node("header", undefined, "report-header");
  heading.append(node("div", "TAXONOME / DETERMINISTIC READOUT", "eyebrow"), node("h1", report.title),
    node("p", "Baseline-relative outcomes, complete coverage and a direct path to recorded evidence.", "report-deck"));
  const inventory = node("div", undefined, "report-inventory");
  for (const [value, label] of [[new Set(report.members.map(member => member.run.id)).size, "attempt"],
    [report.members.length, "trajectory slot"], [report.evaluations.length, "assessment"],
    [report.profiles.length, "exact profile"]]) {
    const item = node("span");
    item.append(node("strong", exactMetric(value)), document.createTextNode(` ${label}${value === 1 ? "" : "s"}`));
    inventory.append(item);
  }
  heading.append(inventory);
  const comparisonScope = node("div", undefined, "comparison-scope");
  const baselineBox = node("div", undefined, "baseline-box");
  const alternativesBox = node("div", undefined, "alternative-surfaces");
  comparisonScope.append(baselineBox, alternativesBox);
  heading.append(comparisonScope);
  const tasks = node("div", undefined, "experiment-task");
  tasks.append(node("span", report.scenarios.length === 1 ? "Task" : "Tasks", "muted"));
  for (const scenario of report.scenarios) {
    const description = scenario.task?.trim() || scenario.label;
    if (description.length > 240) {
      const disclosure = node("details");
      disclosure.append(node("summary", `${description.slice(0, 240).trimEnd()}...`),
        node("p", description, "task-description"));
      tasks.append(disclosure);
    } else {
      tasks.append(node("p", description, "task-description"));
    }
  }
  comparisonScope.append(tasks);
  surface.append(heading);
  const navigation = node("nav", undefined, "section-nav");
  navigation.setAttribute("aria-label", "Report sections");
  for (const [id, label] of [["comparison", "01 Overview"],
    ...(report.analysis ? [["analysis", "Analysis & insights"], ["improvements", "Product-surface improvements"]] : []),
    ["metrics", "02 Detailed metrics"], ["coverage", "03 Coverage"], ["behavior", "04 Behaviors"], ["sources", "05 Sources"], ["evidence", "06 Evidence"], ["methodology", "07 Methodology"]]) {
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
  // Distinct scenario IDs can share a display label. Keep their options and chart cohorts distinguishable.
  const seenLabels = new Set(["All scenarios"]);
  const duplicateLabels = new Set();
  for (const { label } of report.scenarios) {
    if (seenLabels.has(label)) duplicateLabels.add(label);
    seenLabels.add(label);
  }
  const scenarioLabels = new Map(report.scenarios.map(({ id, label }) => [id, duplicateLabels.has(label) ? `${label} (${id})` : label]));
  const scenario = select("Scenario", [["", "All scenarios"], ...scenarioLabels]);
  const profile = select("Profile", [["", "All profiles"], ...report.profiles.map(item => [item.id, item.label])]);
  const behavior = select("Behavior", [["", "All taxonomy elements"], ...report.taxonomy.elements.map(item => [item.id, item.label])]);
  const aggregateVersions = node("input");
  aggregateVersions.type = "checkbox";
  aggregateVersions.checked = true;
  aggregateVersions.setAttribute("aria-label", "Aggregate versions");
  if (report.profiles.some(item => componentVersions(item).length)) {
    const control = node("label", undefined, "version-aggregation");
    const label = node("span", "Aggregate versions");
    control.append(aggregateVersions, label,
      node("small", "Aggregate raw records across recorded component versions throughout the report. Turn off to inspect exact versions; original records and evidence remain available.", "muted"));
    filters.append(control);
  }
  const importedLabel = report.imported_results.kind === "scope-attempts" ? "Imported attempt" : "Legacy";
  const metricKind = kind => kind === "taxonomy" ? "Taxonomy behavior" : `${importedLabel} ${kind === "imported-gate" ? "gate" : "criterion"}`;
  surface.append(filters);
  const content = node("div");
  surface.append(content);
  let generation = 0;
  let selectedEvaluationId = environment?.initialFinding ?? (!environment?.embedded ? globalThis.location?.hash.slice(1) : undefined);
  const initialFinding = sourceReport.evaluations.find(record => record.id === selectedEvaluationId);
  let initialFindingFocus = Boolean(initialFinding);
  let selectedMemberId = initialFinding?.member_id;
  let evidenceMemberFilter = initialFinding?.member_id ?? "";
  let findingSearch = "";
  let findingVerdictFilter = "";
  let focusEvidence = false;
  let selectedMetricKey;
  let comparisonDetailsOpen = false;
  const expandedGroups = new Set();
  let exactProfileBeforeGrouping = "";
  let groupingWasEnabled = false;

  async function render() {
    const current = ++generation;
    for (const view of views.splice(0)) view.finalize();
    content.replaceChildren();
    const aggregation = aggregateReportProfiles(sourceReport, aggregateVersions.checked);
    const report = aggregation.report;
    const styles = completionSeriesStyles(sourceReport, aggregation.enabled);
    // Describe the full reference cohort, independently of chart/profile filters.
    const baseline = report.profiles.find(profile => profile.id === report.baseline_profile_id);
    const baselineMembers = report.members.filter(member => member.run.profile.id === report.baseline_profile_id);
    const baselineAttempts = new Set(baselineMembers.map(member => member.run.id)).size;
    const baselineOriginals = aggregation.enabled
      ? aggregation.projection.groups.find(group => group.id === report.baseline_profile_id)?.profileIds ?? []
      : [report.baseline_profile_id];
    baselineBox.replaceChildren(node("strong", `Baseline · ${productSurfaceLabel(baseline)}`),
      node("span", `${baselineAttempts} ${report.imported_results.kind === "scope-attempts" ? "attempt" : "run"}${baselineAttempts === 1 ? "" : "s"}`));
    if (aggregation.enabled) {
      baselineBox.append(node("span", "Pooled across profile versions"));
      const link = node("a", "View contributing versions");
      link.href = "#baseline-sources";
      baselineBox.append(link);
    }
    const alternatives = node("ul", undefined, "surface-list");
    for (const alternative of report.profiles.filter(profile => profile.id !== report.baseline_profile_id)) {
      const style = styles.get(alternative.id);
      if (!style) throw new Error(`Missing product-surface style ${alternative.id}`);
      const item = node("li");
      item.dataset.profileId = alternative.id;
      const swatch = node("span", undefined, "surface-swatch");
      swatch.setAttribute("aria-hidden", "true");
      swatch.style.backgroundColor = style.color;
      item.append(swatch, node("span", productSurfaceLabel(alternative)));
      alternatives.append(item);
    }
    alternativesBox.replaceChildren(node("span", "Compared with", "muted"), alternatives);
    alternativesBox.hidden = !alternatives.childElementCount;
    const presentationProfiles = reportProfilePresentation(report);
    surface.dataset.profileGrouping = aggregation.enabled ? "aggregate-versions" : "exact";
    const profileLabel = id => {
      const identity = presentationProfiles.identity(id);
      return aggregation.enabled ? productSurfaceLabel(report.profiles.find(profile => profile.id === id)) : identity.label;
    };
    const profileId = item => item.profile_id;
    // Selectors change their optgroups, never the selected original profile/member ID.
    const populateOptions = (input, rows, identify, choice, placeholder, groupMembers = false) => {
      const previous = input.value;
      input.replaceChildren();
      if (placeholder) {
        const option = node("option", placeholder);
        option.value = "";
        input.append(option);
      }
      const facets = groupMembers && aggregation.enabled
        ? report.profiles.map(item => ({ group: { key: item.id, title: profileLabel(item.id) },
          rows: rows.filter(row => identify(row) === item.id) })).filter(facet => facet.rows.length)
        : presentationProfiles.facets(rows, identify);
      for (const facet of facets) {
        const parent = facet.group ? node("optgroup") : input;
        if (facet.group) {
          parent.label = facet.group.title;
          parent.dataset.profileGroup = facet.group.key;
          input.append(parent);
        }
        for (const row of facet.rows) {
          const [value, label] = choice(row);
          const option = node("option", label);
          option.value = value;
          option.dataset.profileId = identify(row);
          parent.append(option);
        }
      }
      if ([...input.options].some(option => option.value === previous)) input.value = previous;
    };
    let selectedProfile = profile.value;
    if (aggregation.enabled && !groupingWasEnabled) {
      exactProfileBeforeGrouping = selectedProfile;
      selectedProfile = selectedProfile ? aggregation.projection.identity(selectedProfile).group.id : "";
    } else if (!aggregation.enabled && groupingWasEnabled) {
      selectedProfile = exactProfileBeforeGrouping &&
        reportProfilePresentation(sourceReport, true).identity(exactProfileBeforeGrouping).group.id === selectedProfile ? exactProfileBeforeGrouping : "";
    }
    groupingWasEnabled = aggregation.enabled;
    populateOptions(profile, report.profiles, item => item.id,
      item => [item.id, aggregation.enabled ? profileLabel(item.id) : presentationProfiles.identity(item.id).exactLabel], "All profiles");
    profile.value = [...profile.options].some(option => option.value === selectedProfile) ? selectedProfile : "";
    const matchesScenario = id => !scenario.value || scenario.value === id;
    const members = report.members.filter(member => matchesScenario(member.run.scenario.id) && (!profile.value || member.run.profile.id === profile.value));
    // All is still a single statistical cohort when the report contains exactly one scenario.
    const scenarioId = scenario.value || (report.scenarios.length === 1 ? report.scenarios[0].id : undefined);
    const cohortLabel = (id, label) => scenarioId ? label : `${scenarioLabels.get(id)} / ${label}`;
    const profileTable = (headers, rows, cells, caption, identify = profileId) => {
      const ordered = presentationProfiles.arrange(rows, identify);
      return table(headers, ordered.map(cells), caption, ordered.map(row => {
        const identity = presentationProfiles.identity(identify(row));
        return { id: identity.id, group: presentationProfiles.active ? identity.group : undefined };
      }));
    };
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
        const directions = [...new Set(rows.map(row => row.direction ?? "undirected"))];
        block.append(chartDirection(directions.length === 1 ? directions[0] : "mixed", options.directionNote));
        const target = node("div", undefined, "vega-chart");
        target.tabIndex = 0;
        target.setAttribute("role", "region");
        target.setAttribute("aria-label", `${options.title}; horizontally scrollable on narrow screens`);
        block.append(target);
        const view = new vega.View(vega.parse(barSpec(rows, {
          ...options, themeRoot: surface, width: Math.max(640, Math.min(960, surface.clientWidth - 64)),
        })), { renderer: "svg" }).initialize(target).hover();
        views.push(view);
        view.addSignalListener("selected", (_name, value) => {
          if (value?.profile_id) {
            profile.value = value.profile_id;
            if (value.element_id || value.kind === "taxonomy") behavior.value = value.element_id ?? value.metric_key;
            refresh();
          }
        });
        await view.runAsync();
        if (current !== generation) { view.finalize(); return; }
    };
    const summary = section("comparison", "01 / Overview", "Compare task outcomes, completion speed, elapsed or coding time, and reported tokens. Descriptive, unpaired comparisons—not causal effects.");
    renderAnalysis(section, sourceReport, member => {
      if (scenario.value && scenario.value !== member.run.scenario.id) scenario.value = member.run.scenario.id;
      profile.value = "";
      behavior.value = "";
      selectedMemberId = member.id;
      evidenceMemberFilter = member.id;
      selectedEvaluationId = undefined;
      focusEvidence = true;
      refresh();
    });
    const metricSection = section("metrics", "02 / Detailed metrics",
      "Inspect output-token relationships, exact measurements and source records. Coding-stage and attempt elapsed seconds are distinct; reported tokens are not dollar cost.");
    const coverage = section("coverage", "03 / Population & outcome coverage", "All selected members and evaluation states are retained. Pass/fail denominators exclude skipped, absent and non-applicable verdicts; incomplete cohorts are not comparable.");
    const states = ["observed", "negative", "indeterminate", "inapplicable", "failed", "missing", "not-evaluable"];
    const slots = members.flatMap(member => member.coverage.filter(item => !behavior.value || item.element_id === behavior.value));
    const counts = states.map(state => ({ state, count: slots.filter(item => item.state === state).length }));
    coverage.append(node("p", `${members.length} / ${report.members.length} packaged trajectories in view · ${new Set(members.map(member => member.run.id)).size} distinct runs · ${aggregation.enabled ? `${report.profiles.length} pooled groups from ${sourceReport.profiles.length} original profile revisions` : `${report.profiles.length} packaged profiles`}`, "population"));
    coverage.append(table(["Taxonomy coverage state", "Member × element slots"], counts.map(item => [item.state, item.count]), "Complete taxonomy assessment coverage"));
    if (aggregation.enabled) {
      const profileCoverage = report.profiles.filter(item => members.some(member => member.run.profile.id === item.id));
      coverage.append(profileTable(["Exact profile", "Trajectory slots", "Distinct runs", ...states],
        profileCoverage, item => {
          const selected = members.filter(member => member.run.profile.id === item.id);
          const coverage = selected.flatMap(member => member.coverage.filter(entry => !behavior.value || entry.element_id === behavior.value));
          return [profileLabel(item.id), selected.length, new Set(selected.map(member => member.run.id)).size,
            ...states.map(state => coverage.filter(entry => entry.state === state).length)];
        }, "Per-group taxonomy coverage from original trajectory slots", item => item.id));
    }
    const missing = counts.find(item => item.state === "missing").count;
    if (missing) coverage.append(node("p", `${missing} taxonomy evaluation slots are missing. No model was called. Imported legacy behavior prose is excluded; a one-time evaluation requires separate approval.`, "notice"));
    const selectedRunIds = new Set(members.map(member => member.run.id));
    const runs = report.imported_results.runs.filter(run => selectedRunIds.has(run.id));
    const outcomes = [...new Set(runs.map(run => run.status))].map(status => ({ status, count: runs.filter(run => run.status === status).length }));
    await chart(coverage, outcomes.map(item => ({ ...item, annotation: `${item.count} runs` })), { x: "count", label: "status", title: "Imported run outcome count",
      directionNote: "Interpret each status separately; a larger status count is not inherently better." });
    if (current !== generation) return;
    coverage.append(table(["Imported run status", "Run count"], outcomes.map(item => [item.status, item.count]), "Imported outcome coverage"));

    const cohort = { report, aggregation, members, profileLabel, profileTable, chart, current };
    if (!scenarioId) {
      // Counts can be combined; rates, distributions and completion horizons belong to individual tasks.
      const countsByScenario = new Map();
      for (const member of members) {
        const id = member.run.scenario.id;
        const count = countsByScenario.get(id) ?? { slots: 0, attempts: new Set() };
        count.slots++;
        count.attempts.add(member.run.id);
        countsByScenario.set(id, count);
      }
      summary.append(node("h3", "All scenarios"), node("p",
        `${members.length} trajectory slots · ${selectedRunIds.size} distinct attempts. Select a scenario to inspect its distributions and completion horizon.`));
      summary.append(table(["Scenario", "Trajectory slots", "Distinct attempts", "Action"], report.scenarios.map(item => {
        const showOnly = node("button", "Show only this scenario");
        showOnly.type = "button";
        showOnly.addEventListener("click", () => { scenario.value = item.id; refresh(); });
        const count = countsByScenario.get(item.id);
        return [scenarioLabels.get(item.id), count?.slots ?? 0, count?.attempts.size ?? 0, showOnly];
      }), "Population by scenario", [], true));
      const byScenario = new Map();
      for (const item of report.comparisons) {
        if (!byScenario.has(item.scenario_id)) byScenario.set(item.scenario_id, []);
        byScenario.get(item.scenario_id).push(item);
      }
      const rows = report.scenarios.flatMap(item => comparisonSelection(
        { ...report, comparisons: byScenario.get(item.id) ?? [] }, presentation, item.id, profile.value, selectedMetricKey,
      ).comparisons.map(row => [scenarioLabels.get(item.id), profileLabel(row.profile_id), row.label, rate(row), rate(row.baseline), delta(row), row.verdict]));
      metricSection.append(table(["Scenario", "Profile", "Measurement", "Profile rate", "Baseline rate", "Delta", "Verdict"],
        rows, "Comparisons within each scenario; rates are not pooled across tasks"));
    } else {
      await renderScenarioMetrics(cohort, { scenarioId, summary, metricSection, coverage, styles, presentationProfiles, profileId });
    }
    if (current !== generation) return;
    await renderRecords(cohort, { section, matchesScenario, cohortLabel, baselineOriginals, populateOptions });
  }

  /** Completion horizons and distributions require a single task, even in a mixed-scenario report. */
  async function renderScenarioMetrics({ report, aggregation, members, profileLabel, profileTable, chart, current },
    { scenarioId, summary, metricSection, coverage, styles, presentationProfiles, profileId }) {
    const selection = comparisonSelection(report, presentation, scenarioId, profile.value, selectedMetricKey);
    const selectedDefinition = selection.selected;
    const comparisons = presentationProfiles.arrange(selection.comparisons, profileId);
    // Keep the baseline and scenario-wide horizon when a viewer hides other profiles.
    const completionGate = presentation.primary_outcome ?? sourceReport.headline_metric;
    const turns = deriveTurnsMetric(sourceReport, completionGate,
      id => aggregation.enabled ? aggregation.projection.identity(id).group.id : id);
    const scenarioCurve = completionByTurn(sourceReport,
      turns.samples.filter(sample => sample.scenario_id === scenarioId), completionGate);
    const displayMetrics = { ...report.run_metrics,
      definitions: [...(report.run_metrics?.definitions ?? []), turns.definition],
      samples: [...(report.run_metrics?.samples ?? []), ...turns.samples],
      summaries: [...(report.run_metrics?.summaries ?? []), ...turns.summaries] };
    const completionEffects = new Map(integratedCompletionLift(scenarioCurve, report.baseline_profile_id,
      report.comparisons.filter(item => item.scenario_id === scenarioId &&
        item.kind === completionGate?.kind && item.metric_key === completionGate?.metric_key))
      .map(item => [item.profile_id, item]));
    summary.append(node("h3", "Comparison at a glance", "comparison-summary-title"));
    if (!selectedDefinition) summary.append(node("p", "No configured primary outcome", "notice"));
    const reference = report.profiles.find(item => item.id === report.baseline_profile_id);
    summary.append(node("p", `${members.length}/${report.members.length} trajectory slots · ${new Set(members.map(member => member.run.id)).size}/${new Set(report.members.map(member => member.run.id)).size} distinct ${report.imported_results.kind === "scope-attempts" ? "attempts" : "runs"} · ${aggregation.enabled ? "Product surfaces pooled across models/harnesses, including baseline" : "Exact versions"}. Taxonomy uses trajectories; imported outcomes use attempts/runs.`, "comparison-population muted"));
    for (const reason of new Set(comparisons.map(item => item.not_comparable_reason).filter(Boolean))) {
      summary.append(node("p", reason, "notice"));
    }
    const groupingPolicy = aggregation.enabled
      ? "Aggregation ON: product-surface groups deliberately pool models, harnesses and instructions across component versions. Taxonomy uses trajectories; outcomes and run metrics use distinct attempts, not profile percentages or medians. Differences describe the observed context mix, not matched or causal effects. Inspect execution-context balance for the configuration breakdown."
      : "Grouped automatically by recorded tools, resources, skills, MCP servers and extensions. Model, harness settings and instructions are variant context, not product surface. Rates and medians stay per variant; nothing is pooled. Opaque extension labels are preserved, not interpreted. — means no valid recorded measurement.";
    const durationMetric = ["coding_seconds", "elapsed_seconds"].find(id => report.run_metrics?.summaries.some(item =>
      item.metric_id === id && item.scenario_id === scenarioId && item.n > 0)) ?? "coding_seconds";
    const headerLabels = [aggregation.enabled ? "Aggregated component-version group / originals" : "Surface combination / variants", "Outcome rate",
      `Multi-Turn lift${scenarioCurve.horizon ? ` · ${scenarioCurve.horizon} turns` : ""}`, "Behavior assessments",
      "Turn distribution", durationMetric === "elapsed_seconds" ? "Elapsed distribution (s)" : "Coding distribution (s)", "Token distribution"];
    const plotExplanation = "Box: Q1–Q3. Stroke: median. Whiskers: observed values within 1.5 IQR. Dots retain tails; fewer than three samples show actual observations, and constants share one position. Each metric uses a shared full-range scale across visible profiles; n counts usable measurements, not trajectory slots.";
    const headerExplanations = [
      undefined,
      () => [node("strong", "Outcome rate"),
        node("p", `This row's results for ${selectedDefinition?.label ?? "the selected outcome"}: positive / assessed records and their percentage. The baseline's rate appears in its own row, not repeated in each profile row.`),
        node("p", selectedDefinition?.kind === "taxonomy"
          ? "Taxonomy rates count assessed trajectory slots. Missing, indeterminate and inapplicable assessments do not count as negative results."
          : "Imported gate/criterion rates count distinct attempts or runs, not trajectory slots. Missing or skipped verdicts are excluded from assessed counts."),
        node("p", "These are the selected outcome's recorded verdicts, not completion speed. Choosing an alternative measurement changes these rates; Multi-Turn lift still uses the primary overall gate.", "muted")],
      () => [node("strong", "Integrated Completion Lift"), completionLiftFormula(), ...completionShareDefinition(),
        node("p", `B is the common supported scenario horizon${scenarioCurve.horizon ? ` (${scenarioCurve.horizon} turns here)` : " (unavailable here)"}. The result is an absolute difference in percentage points.`),
        node("p", "Earlier completion earns credit at more budgets. Positive is Lift; negative is Drag. Incomplete or unavailable comparisons make the lift unavailable. Surface aggregation pools execution contexts descriptively. At B = 1, this reduces to ordinary absolute success-rate lift.")],
      () => [node("strong", "Behavior assessments"),
        node("p", "Recorded behavioral assessment results / expected assessments for this row's profile. Each trajectory × behavior pair counts once, across all behaviors or the selected Behavior filter."),
        node("p", "Observed, negative, indeterminate and inapplicable results count as assessed. Failed evaluations, missing assessments and trajectories that could not be evaluated remain in the total but not the assessed count."),
        node("p", "This is behavioral-assessment coverage, not task-outcome coverage, a behavior's prevalence, or a task-completion rate. The outcome rate and Multi-Turn lift are unchanged by this count.", "muted")],
      () => [node("strong", "Turn distribution"),
        node("p", "Coding/evaluation iterations to the first recorded overall primary-gate pass. The median and mini-plot describe observed completions only, not ATIF steps, messages or tool calls."),
        node("p", "Noncompleters are not assigned zero, the stopping turn or the maximum budget. Incomplete n=x/y coverage explains not-reached, missing and invalid histories. Multi-Turn lift, unlike this distribution, retains known noncompleters in its denominator."),
        node("p", plotExplanation, "muted")],
      () => [node("strong", headerLabels[5]),
        node("p", displayMetrics.definitions.find(item => item.id === durationMetric)?.description ??
          (durationMetric === "elapsed_seconds" ? "Recorded attempt elapsed duration in seconds." : "Recorded coding-stage duration in seconds.")),
        node("p", "Coding-stage time and total attempt elapsed time are distinct measurements, not interchangeable estimates. Missing or invalid values are excluded; the coverage indicator explains usable / total attempts."),
        node("p", plotExplanation, "muted")],
      () => [node("strong", "Token distribution"),
        node("p", displayMetrics.definitions.find(item => item.id === "total_tokens")?.description ?? "Recorded total tokens per original attempt."),
        node("p", "Reported tokens are not dollar cost and are not output tokens alone. Input/output/cache accounting follows the retained source contract. Partial subtotals, missing and invalid values are excluded from complete-token statistics, with exclusions shown in n=x/y coverage."),
        node("p", plotExplanation, "muted")],
    ];
    const headers = headerLabels.map((label, index) => index ? { label, tooltip: headerExplanations[index] } : label);
    const grouped = table(headers, [], aggregation.enabled
      ? "Aggregated raw records · shared full-range distributions; original profiles remain inspectable"
      : "Per-variant comparison · shared full-range distributions; no pooled rates or medians");
    grouped.classList.add("surface-comparison");
    const groupTable = grouped.querySelector("table");
    groupTable.querySelector("tbody").remove();
    const distributions = new Map([turns.definition.id, durationMetric, "total_tokens"].map(id => [id,
      inlineDistributions(displayMetrics, scenarioId, id, comparisons.map(item => item.profile_id))]));
    const metricSummary = (profileId, metricId) => {
      const definition = displayMetrics.definitions.find(item => item.id === metricId);
      return definition ? inlineMetricCell(distributions.get(metricId), profileId, definition) : "No recorded metric summary";
    };
    // Count original trajectory × behavior slots, including valid non-binary assessment results.
    const behaviorAssessmentCoverage = profileId => {
      const slots = members.filter(member => member.run.profile.id === profileId)
        .flatMap(member => member.coverage.filter(entry => !behavior.value || entry.element_id === behavior.value));
      const assessed = slots.filter(entry => ["observed", "negative", "indeterminate", "inapplicable"].includes(entry.state));
      return `${assessed.length}/${slots.length}`;
    };
    const completionCell = profileId => {
      const item = completionEffects.get(profileId);
      const cell = node("div", undefined, "integrated-completion-lift");
      cell.dataset.profileId = profileId;
      cell.dataset.horizon = String(scenarioCurve.horizon);
      cell.dataset.deltaPp = item?.delta_pp == null ? "" : String(item.delta_pp);
      const reason = item?.not_comparable_reason ?? "No overall gate histories are available for this profile.";
      const verdict = item?.verdict ?? "Not comparable";
      const value = node("div", undefined, `completion-lift-value compact-effect ${verdict.toLowerCase().replaceAll(" ", "-")}`);
      if (verdict === "Lift" || verdict === "Drag") {
        const indicator = node("span", verdict === "Lift" ? "↑" : "↓", "effect-indicator");
        indicator.setAttribute("aria-hidden", "true");
        value.append(indicator);
      }
      if (item?.delta_pp == null) value.append(node("strong", "Not comparable", "effect-delta"));
      else value.append(node("strong", `${item.delta_pp > 0 ? "+" : ""}${item.delta_pp.toFixed(1)} pp`, "effect-delta"),
        node("span", `· ${profileId === report.baseline_profile_id ? "Reference" : verdict}`, "effect-verdict"));
      cell.append(value);
      cell.append(node("small", `${item?.known ?? 0}/${item?.population ?? 0} histories`, "muted"));
      if (item?.delta_pp == null) cell.append(node("small", reason, "muted"));
      return cell;
    };
    const values = item => {
      return [
        rate(item), completionCell(item.profile_id),
        behaviorAssessmentCoverage(item.profile_id),
        metricSummary(item.profile_id, turns.definition.id), metricSummary(item.profile_id, durationMetric), metricSummary(item.profile_id, "total_tokens"),
      ];
    };
    const comparisonCohorts = aggregation.enabled
      ? comparisons.flatMap(comparison => comparisonGroups(report, [comparison]))
      : comparisonGroups(report, comparisons);
    for (const [index, group] of comparisonCohorts.entries()) {
      const body = node("tbody");
      body.dataset.surfaceGroup = String(index);
      const overview = node("tr", undefined, "group-overview");
      const name = node("td");
      const identity = presentationProfiles.identity(group.variants[0].profile.id);
      if (presentationProfiles.active) body.dataset.profileGroup = identity.group.key;
      const groupLabel = aggregation.enabled ? profileLabel(group.variants[0].profile.id)
        : presentationProfiles.active ? identity.group.title : group.label;
      name.append(node("strong", `${group.baseline ? "Baseline · " : ""}${groupLabel}`, "surface-label"));
      const expand = node("button", `+ ${group.variants.length}`);
      expand.type = "button";
      expand.setAttribute("aria-label", `Show variants for ${groupLabel}`);
      expand.setAttribute("aria-controls", `surface-variants-${index}`);
      expand.setAttribute("aria-expanded", String(expandedGroups.has(group.key)));
      name.append(expand);
      overview.append(name);
      const overviewValues = group.variants.length === 1 ? values(group.variants[0].comparison)
        : ["Per-variant values below", "Per-variant values below", `${group.variants.length} separate variants`,
          "Not pooled · expand", "Not pooled · expand", "Not pooled · expand"];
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
        identity.dataset.profileId = variant.profile.id;
        identity.append(node("strong", variant.profile.label), node("code", variant.profile.id), node("small", variant.grouping.source, "muted"));
        if (aggregateVersions.checked) {
          for (const ref of componentVersions(variant.profile)) identity.append(node("small", ref, "component-revision"));
        }
        const context = node("details", undefined, "variant-context");
        context.append(node("summary", "Model, harness & instructions"),
          node("pre", JSON.stringify(variant.grouping.context, null, 2)));
        const configuration = node("details", undefined, "variant-context");
        configuration.append(node("summary", "Recorded product configuration"),
          node("pre", variant.grouping.configuration === undefined
            ? "Unavailable; this profile is not merged with others." : JSON.stringify(variant.grouping.configuration, null, 2)));
        identity.append(context, configuration);
        if (aggregation.enabled) {
          const originals = variant.profile.metadata.source_profiles;
          const versions = node("details", undefined, "original-versions");
          versions.append(node("summary", `Original profile versions and measurements (${originals.length})`));
          const retainedMetric = (profileId, metricId) => {
            const item = sourceReport.run_metrics.summaries.find(item => item.profile_id === profileId &&
              item.scenario_id === scenarioId && item.metric_id === metricId);
            if (!item?.n) return `No complete samples (n=0/${item?.population ?? 0})`;
            const label = metricValue(item.median, metricId === "total_tokens" ? "tokens" : "seconds");
            label.removeAttribute("title");
            label.append(` (n=${item.n}/${item.population})${item.partial ? `; ${item.partial} partial excluded` : ""}`);
            return label;
          };
          versions.append(table(["Original profile", "Exact source identity", "Original outcome / assessed",
            "Duration median / n", "Token median / n", "Inspect"], originals.map(original => {
            const comparison = sourceReport.comparisons.find(item => item.profile_id === original.id &&
              item.scenario_id === scenarioId && selectedDefinition && metricIdentity(item) === metricIdentity(selectedDefinition));
            const inspect = node("button", "Inspect original profile");
            inspect.type = "button";
            inspect.addEventListener("click", () => {
              exactProfileBeforeGrouping = original.id;
              profile.value = variant.profile.id;
              aggregateVersions.checked = false;
              refresh();
            });
            return [[original.label, ...componentVersions(original)].join(" · "), original.id, rate(comparison),
              retainedMetric(original.id, durationMetric), retainedMetric(original.id, "total_tokens"), inspect];
          }), "Original version measurements; inspect to return to the exact-profile view"));
          identity.append(versions);
        }
        if (variant.comparison.not_comparable_reason) identity.append(node("p", variant.comparison.not_comparable_reason, "muted"));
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
    summary.append(grouped,
      node("p", "Boxes: Q1–Q3 · stroke: median · whiskers: observed 1.5-IQR range · dots: all tails, or actual observations when n<3. Constants show one position. Shared full-range linear scale per metric; labels retain median and n. Turns show first overall gate pass for observed completions only; noncompleters are excluded and disclosed in n, never assigned a completion turn.", "inline-plot-legend muted"),
      node("p", "On narrow screens, scroll the table horizontally; focus it and use Left/Right arrow keys.", "table-scroll-hint muted"));
    // Keep the key charts next to the table, ahead of optional comparison explanations.
    const overviewVisuals = node("div", undefined, "overview-visuals");
    const overviewDistributions = node("div", undefined, "distribution-grid overview-distributions");
    summary.append(overviewVisuals);
    // A native disclosure is available to touch, keyboard and screen-reader users.
    const completionHelp = node("details", undefined, "completion-lift-help");
    completionHelp.append(node("summary", "What is Multi-Turn lift?"),
      node("p", "Multi-Turn lift is the report label for Integrated Completion Lift: a single experience metric combining whether attempts complete and how soon. Positive is Lift; negative is Drag. Each integer budget checkpoint has equal weight, so earlier completion earns credit at more checkpoints. It can trade some late successes for faster successes; it does not prioritize final success above speed."),
      completionLiftFormula(), ...completionShareDefinition(),
      node("p", `F(k) is the fraction of original attempts whose first overall gate pass occurs by turn k; B is the common supported scenario horizon${scenarioCurve.horizon ? ` (${scenarioCurve.horizon} here, ${scenarioCurve.horizon_basis})` : ""}. Gate: ${completionGate?.label ?? "not configured"}. Turns mean coding/evaluation iterations, not messages or tool calls. Profile filters keep the baseline and horizon; changing the scenario or version aggregation can change B. This metric always uses that primary gate, not the alternative comparison measurement.`),
      node("p", "At B=1 this is the ordinary absolute success-rate difference, not relative percentage lift. With B=10, completion at turn 3 scores 80%, turn 5 scores 60%, and no completion within the horizon scores 0%; the first profile has +20 pp integrated lift over the second."),
      node("p", "Known noncompleters remain in fixed attempt denominators. Missing/invalid histories do not count as failures: incomplete or context-incompatible profile/baseline comparisons are Not comparable. Open nonpassing histories shorten the common horizon; verified terminal failures remain noncompletions, without inventing executed turns. The score is descriptive, not causal or an industry-standard benchmark."));
    summary.append(completionHelp);
    if (!comparisons.length || !comparisons.some(item => item.profile_id !== report.baseline_profile_id && item.delta_pp !== null)) {
      summary.append(node("p", "Not comparable for this outcome/cohort: a complete compatible baseline and assessed variant are required. Missing assessments are not zero or favorable lift.", "notice"));
    }
    const details = node("details", undefined, "comparison-details");
    details.open = comparisonDetailsOpen;
    details.append(node("summary", "Reference, comparison method, charts & alternatives"));
    if (typeof reference?.metadata?.report_reference === "string") {
      details.append(node("p", reference.metadata.report_reference, "notice"));
    }
    details.append(node("p", groupingPolicy, "muted"));
    if (selectedDefinition) details.append(node("p", `${selectedDefinition.label} · ${metricKind(selectedDefinition.kind)} · Exact metric identity: ${selectedDefinition.metric_key}`, "metric-identity"));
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
      ...item, profile: profileLabel(item.profile_id),
      annotation: `${delta(item)} · ${item.verdict}`,
    })), { x: "delta_pp", label: "profile", title: selectedDefinition?.kind === "taxonomy" ? "Baseline-relative behavior prevalence delta" : "Baseline-relative pass-rate delta", zero: true, profiles: true,
      directionNote: "For the selected outcome's rate difference from the baseline; no causal effect is implied." });
    if (current !== generation) return;
    const outcomeLabel = selectedDefinition?.kind === "taxonomy" ? "observed" : "pass";
    details.append(profileTable(["Profile", "Metric", `Profile ${outcomeLabel} / assessed`, `Baseline ${outcomeLabel} / assessed`, "Population (profile / baseline)", "Delta", "Verdict"],
      comparisons, item => [profileLabel(item.profile_id), item.label, rate(item), rate(item.baseline), `${item.population} / ${item.baseline?.population ?? 0}`, delta(item), item.verdict], `Headline comparison · ${metricKind(selectedDefinition?.kind)}`));

    coverage.append(contextBalanceView(deriveContextBalance(sourceReport, scenarioId,
      aggregateVersions.checked, members.map(member => member.id)), sourceReport,
    id => profileLabel(aggregation.enabled ? aggregation.projection.identity(id).group.id : id)));

    if (report.run_metrics) {
      const selectedAttempts = scenarioCurve.attempts.filter(attempt => !profile.value || attempt.profile_id === profile.value);
      const curve = { ...scenarioCurve, attempts: selectedAttempts,
        population: selectedAttempts.length, known: selectedAttempts.filter(attempt => attempt.known).length,
        unknown: selectedAttempts.filter(attempt => !attempt.known).length,
        series: scenarioCurve.series.filter(series => !profile.value || series.profile_id === profile.value) };
      overviewVisuals.append(completionCurveView(curve, profileLabel, report.baseline_profile_id,
        presentation.primary_outcome ?? sourceReport.headline_metric, styles));
      overviewVisuals.append(overviewDistributions);
      const metrics = displayMetrics;
      const metricGrid = node("div", undefined, "distribution-grid");
      const inspect = sample => {
        profile.value = sample.profile_id;
        selectedMemberId = sample.member_ids[0];
        focusEvidence = true;
        refresh();
      };
      const outputTurns = deriveOutputTurns(sourceReport, curve.attempts);
      const outputSteps = deriveOutputSteps(sourceReport, outputTurns.pairs);
      for (const [dimension, paired] of [["turns", outputTurns], ["steps", outputSteps]]) {
        const isSteps = dimension === "steps";
        const plot = node("article", undefined, "output-turns");
        plot.id = `output-tokens-vs-${dimension}`;
        plot.append(node("h3", `Output tokens vs ${dimension}`),
          node("p", isSteps
            ? "One point per original coding attempt. X counts ALL canonical coding ATIF step records (user/system/agent), summed over the same captured sessions as Y's cumulative OUTPUT tokens: iterations 1 through first overall gate pass, or through the actual observed stop without a pass. Nested tool calls/results are not additional steps; turns and judge/taxonomy evaluations are not step samples. Record granularity can vary by harness; this is not a standardized action count. Circles are completions; downward triangles are confirmed terminal failures; crosses mean other no-pass-observed endpoints. Shared linear scales; no jitter or imputation. Optional bagplot summaries are off by default."
            : "One point per original coding attempt: first overall gate-pass iteration paired with cumulative recorded OUTPUT tokens through that SAME iteration. Circles are observed completions; downward triangles are confirmed terminal failures at their actual stopping iteration; crosses mean no pass observed through that recorded iteration (not necessarily terminal). Prompt/input/cached tokens are not output tokens. Linear scales; no zero imputation or run-total relabeling.", "muted"),
          node("p", `${paired.pairs.filter(pair => pair.state === "available").length}/${paired.pairs.length} selected attempts have complete paired data. Missing, partial and invalid prefixes remain excluded with exact reasons below. Pairing requires explicit attempt/iteration manifest identities and audited, distinct, non-overlapping captured sessions; arbitrary trajectory order is not guessed.`, "muted"));
        if (isSteps) plot.append(node("p", "Step coverage additionally requires full canonical ATIF evidence with matching input hashes/session IDs, unique step IDs and exactly one original-attempt owner per session. Shared/repeated snapshots and continued, nested or copied-context sessions are excluded rather than counted twice. Known output tokens alone do not establish a step/output pair.", "muted"));
        plot.append(table(["Product configuration", "Paired / selected attempts", "Completed pairs",
          "Observed no-pass endpoints", "Missing", "Partial", "Invalid"],
        paired.summaries.map(summary => [
          `${summary.profile_id === report.baseline_profile_id ? "Baseline/reference · " : ""}${profileLabel(summary.profile_id)}`,
          `${summary.paired} / ${summary.population}`, summary.completed, summary.stopped, summary.missing, summary.partial, summary.invalid,
        ]), `Output/${isSteps ? "steps" : "turn"} pairing coverage · original distinct attempts, not trajectory slots`));
        metricSection.append(plot);
        const points = paired.pairs.filter(pair => pair.state === "available");
        if (points.length) {
          const configurations = paired.summaries.map(summary => {
            const style = styles.get(summary.profile_id);
            if (!style) throw new Error(`Missing output/turn configuration style ${summary.profile_id}`);
            return { id: summary.profile_id, color: color(style.color_token),
              dash: style.dash ? style.dash.split(" ").map(Number) : [] };
          });
          const bagplots = isSteps ? outputStepsBagplots(points) : [];
          let bagplotToggle;
          if (isSteps) {
            const control = node("label", undefined, "step-bagplot-control");
            bagplotToggle = node("input");
            bagplotToggle.type = "checkbox";
            bagplotToggle.checked = false;
            control.append(bagplotToggle, document.createTextNode(" Show bagplot / small-sample median and spokes"));
            bagplotToggle.disabled = !bagplots.some(group => group.median);
            plot.append(control, node("p",
              "Completed paired attempts only. n ≥ 15: Tukey halfspace-depth median (open diamond), central bag targeting half the observations, 3× bag fence about that median (not drawn), and outer loop enclosing bag plus nonoutliers. Actual bag membership and ties are reported below, not forced to exactly 50%. Rings flag geometric fence outliers, NOT benchmark failure or significance. Following Rousseeuw, Ruts and Tukey (1999), n < 15 uses the depth median and spokes only: no bag, fence or outlier classification. Constant/collinear cohorts have a univariate median and no bivariate fence. All raw points remain on top, including nonpassing outcomes excluded from these summaries. Filters/version aggregation recompute geometry and reset the toggle off. No smoothing or confidence regions.",
              "muted"));
            const geometry = node("div", undefined, "bagplot-data");
            for (const group of bagplots.filter(group => group.method === "unsupported")) {
              plot.append(node("p", `${profileLabel(group.profile_id)} · completed n=${group.n}: ${group.note}`, "notice"));
            }
            const details = node("details");
            details.append(node("summary", "Bagplot methods, exact geometry and completed-attempt membership"));
            details.append(table(["Product configuration", "Completed paired n", "Method", "Depth median: steps / output tokens",
              "Actual bag / n", "Geometric fence outliers", "Finite-sample details"],
              bagplots.map(group => [profileLabel(group.profile_id), group.n, group.method,
                group.median ? `${exactMetric(group.median.x)} / ${exactMetric(group.median.y)}` : "Unavailable",
                group.method === "bagplot" ? `${group.bag_count} / ${group.n}` : "Not classified",
                group.method === "bagplot" ? group.members.filter(member => member.region === "geometric-outlier").length : "Not classified",
                group.note]), "Completed-pair bagplot summary · geometry is not benchmark success/failure"));
            for (const group of bagplots) {
              const entry = node("details");
              entry.append(node("summary", `${profileLabel(group.profile_id)} · n=${group.n} · ${group.method}`),
                node("pre", JSON.stringify(group, null, 2)));
              details.append(entry);
            }
            geometry.append(details);
            plot.append(geometry);
          }
          const target = node("div", undefined, "vega-chart output-turns-plot");
          target.tabIndex = 0;
          target.setAttribute("role", "region");
          target.setAttribute("aria-label", `Output tokens vs ${dimension}; exact observed scatter points. Exact paired values and provenance follow. Scroll horizontally on narrow screens.`);
          plot.append(chartDirection(isSteps ? "contextual" : "lower", isSteps
            ? "Lower-left uses fewer recorded steps and output tokens, but step granularity varies by harness; this is not a quality ranking."
            : "Lower-left uses fewer turns and output tokens for comparable task outcomes; failed or incomplete attempts are not efficiency wins."), target);
          const spec = (isSteps ? outputStepsSpec : outputTurnsSpec)(
            points.map(pair => ({ ...pair, label: profileLabel(pair.profile_id) })), configurations, bagplots);
          spec.config = { font: getComputedStyle(surface).fontFamily,
            axis: { labelColor: color("--muted-foreground"), titleColor: color("--foreground"),
              gridColor: color("--border"), domainColor: color("--border"), tickColor: color("--border") } };
          const view = new vega.View(vega.parse(spec), { renderer: "svg" }).initialize(target).hover();
          views.push(view);
          if (bagplotToggle) bagplotToggle.addEventListener("change", async () => {
            await view.signal("show_step_bagplot", bagplotToggle.checked).runAsync();
          });
          view.addSignalListener("selected_pair", (_name, pair) => {
            if (pair) inspect(points.find(point => point.run_id === pair.run_id));
          });
          await view.runAsync();
          if (current !== generation) { view.finalize(); return; }
          const ticks = view.scale("output").ticks(6);
          await view.signal("output_ticks", ticks).signal("output_labels",
            Object.fromEntries(ticks.map(value => [value, compactMetric(value)]))).runAsync();
          if (current !== generation) return;
          const legend = node("ul", undefined, "completion-legend");
          for (const summary of paired.summaries) {
            const style = styles.get(summary.profile_id);
            const swatch = svgNode("svg", { width: 48, height: 16, "aria-hidden": "true" });
            if (isSteps) swatch.append(svgNode("line", { class: "completion-series", x1: 0, x2: 48, y1: 8, y2: 8,
              "stroke-dasharray": style.dash, style: `--completion-color: ${style.color}; stroke-width: 1` }));
            swatch.append(svgNode("circle", { class: "completion-point", cx: 24, cy: 8, r: 4,
              style: `--completion-color: ${style.color}` }));
            const item = node("li");
            const bagplot = bagplots.find(group => group.profile_id === summary.profile_id);
            item.append(swatch, node("span", `${summary.profile_id === report.baseline_profile_id ? "Baseline/reference · " : ""}${profileLabel(summary.profile_id)} · paired n=${summary.paired}/${summary.population}${isSteps ? ` · completed-summary n=${summary.completed} · ${bagplot.method}${bagplot.method === "bagplot" ? ` · bag ${bagplot.bag_count}/${bagplot.n}` : " · no fence classification"} (excludes ${summary.stopped} nonpassing pair${summary.stopped === 1 ? "" : "s"})` : ""}`));
            legend.append(item);
          }
          plot.append(legend);
        } else plot.append(node("p", `Output tokens vs ${dimension} unavailable: no complete, supported pairs in this selection. Total input+output tokens cannot be treated as output tokens, and missing histories/evidence are not zero ${dimension}.`, "notice"));
        const pairData = node("details");
        pairData.append(node("summary", "Exact paired points, exclusions and source provenance"));
        pairData.append(table(["Product configuration / original", "Attempt", "State / endpoint",
          ...(isSteps ? ["Canonical ATIF steps"] : []), "Turn", "Output tokens", "Source details"],
          paired.pairs.map(pair => {
            const evidence = node("details");
            evidence.append(node("summary", "Gate and output-component citations"), node("p", pair.reason));
            const gate = node("code", `${pair.gate_source_path}${pair.first_pass_source_path ? `; first pass: ${pair.first_pass_source_path}` : ""}`);
            evidence.append(gate);
            for (const ref of pair.component_refs) evidence.append(node("p",
              `Iteration ${ref.iteration}; member ${ref.member_id}; ${exactMetric(ref.completion_tokens)} output tokens; ${ref.source_path}; input SHA256 ${ref.input_sha256}; session ${ref.session_id}`));
            if (isSteps) for (const ref of pair.step_refs) evidence.append(node("p",
              `Iteration ${ref.iteration}; member ${ref.member_id}; ${exactMetric(ref.steps)} canonical step records (user ${ref.sources.user}, system ${ref.sources.system}, agent ${ref.sources.agent}); ${ref.source_path}; input SHA256 ${ref.input_sha256}; session ${ref.session_id}`));
            const inspectButton = node("button", "Inspect original evidence");
            inspectButton.type = "button";
            inspectButton.addEventListener("click", () => inspect(pair));
            evidence.append(inspectButton);
            return [`${profileLabel(pair.profile_id)} / ${pair.original_profile_id}`, pair.run_id,
              `${pair.state} / ${pair.outcome}`, ...(isSteps ? [pair.steps ?? "Unknown"] : []),
              pair.turn ?? "Unknown", metricValue(pair.output_tokens, "output tokens"), evidence];
          }), `Exact output/${isSteps ? "steps" : "turn"} observations and exclusions · no sampling or imputation`));
        plot.append(pairData);
      }
      metricSection.append(metricGrid, node("p", report.run_metrics.methodology, "muted"));
      const overviewMetricIds = [turns.definition.id, durationMetric, "total_tokens"];
      const metricDefinitions = [...overviewMetricIds.map(id => metrics.definitions.find(definition => definition.id === id)).filter(Boolean),
        ...metrics.definitions.filter(definition => !overviewMetricIds.includes(definition.id))];
      for (const definition of metricDefinitions) {
        const compact = overviewMetricIds.includes(definition.id);
        const isTurns = definition.unit === "iterations";
        const measurement = isTurns ? "turn" : definition.unit === "seconds" ? "duration" : "token";
        const block = node("article", undefined, "distribution");
        block.dataset.metric = definition.id;
        block.append(node("h3", `${definition.label}${definition.unit === "seconds" ? " (seconds)" : ""}`));
        const distributionDetails = node("details", undefined, "distribution-details");
        distributionDetails.append(node("summary", "Definitions, exact statistics & source records"),
          node("p", definition.description, "muted"));
        (compact ? overviewDistributions : metricGrid).append(block);
        const summaries = presentationProfiles.arrange(metrics.summaries.filter(item => item.metric_id === definition.id &&
          item.scenario_id === scenarioId && (!profile.value || item.profile_id === profile.value))
          .map(item => ({ ...item, ...(compact ? { short_label: profileLabel(item.profile_id) } : {}),
            profile_label: `${item.profile_id === report.baseline_profile_id ? "Baseline · " : ""}${profileLabel(item.profile_id)}` }))
          .sort((a, b) => a.profile_id === report.baseline_profile_id ? -1 : b.profile_id === report.baseline_profile_id ? 1 :
            report.profiles.findIndex(item => item.id === a.profile_id) - report.profiles.findIndex(item => item.id === b.profile_id)), profileId);
        const samples = metrics.samples.filter(item => item.metric_id === definition.id &&
          item.scenario_id === scenarioId && (!profile.value || item.profile_id === profile.value));
        const measured = summaries.filter(item => item.n > 0);
        const missingRuns = summaries.reduce((count, item) => count + item.missing, 0);
        const partialRuns = summaries.reduce((count, item) => count + (item.partial ?? 0), 0);
        const invalidRuns = summaries.reduce((count, item) => count + item.invalid, 0);
        const notReached = summaries.reduce((count, item) => count + (item.not_reached ?? 0), 0);
        if (compact) {
          const exclusions = [[notReached, "not reached"], [missingRuns, "missing"],
            [partialRuns, "partial"], [invalidRuns, "invalid"]].filter(([count]) => count)
            .map(([count, label]) => `${count} ${label}`).join(" · ");
          block.append(node("p", `${summaries.reduce((count, item) => count + item.n, 0)}/${samples.length} ${
            isTurns ? "observed completions" : "usable attempts"}${exclusions ? ` · ${exclusions} excluded` : ""}`,
          "overview-measurement-coverage muted"));
        }
        if (isTurns) distributionDetails.append(node("p",
          `${summaries.reduce((count, item) => count + item.n, 0)} observed completions / ${samples.length} selected attempts; ${notReached} not reached in recorded history, ${missingRuns} missing histories, ${invalidRuns} invalid/incomplete histories. Not-reached attempts have no observed completion turn and are excluded from the violin, median and mean; these statistics are conditional on observed completion, not an all-attempt efficiency or success-rate estimate.`,
          notReached || missingRuns || invalidRuns ? "notice" : "muted"));
        if (missingRuns || partialRuns || invalidRuns) (compact ? distributionDetails : block).append(node("p",
          `${summaries.length - measured.length} of ${summaries.length} profiles have no ${partialRuns ? "complete" : "recorded"} ${measurement} measurements (n=0). ${missingRuns} missing run values; ${invalidRuns} invalid.${partialRuns ? ` ${partialRuns} partial ${partialRuns === 1 ? "attempt is" : "attempts are"} excluded from complete-token medians; known subtotals remain in the JSON.` : ""} Every cohort remains in the statistics table; source records remain in the complete JSON.`,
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
            target.dataset.profileIds = JSON.stringify(measured.map(item => item.profile_id));
            target.setAttribute("role", "region");
            target.setAttribute("aria-label", `${definition.label} violin plot; scroll horizontally on narrow screens`);
            block.append(chartDirection("lower", isTurns
              ? "Among observed task completions only; compare completion rates too."
              : definition.unit === "seconds"
                ? "Less time for comparable task outcomes; a faster failed attempt is not a better result."
                : "Less token use for comparable task outcomes, not a quality or dollar-cost measure."), target);
            const minWidth = compact ? Math.max(300, measured.length * 90 + 92) : Math.max(640, measured.length * 150 + 100);
            const spec = violinSpec(measured, samples, definition,
              Math.max(minWidth, target.clientWidth), measured, surface, styles, compact);
            const view = new vega.View(vega.parse(spec), { renderer: "svg" }).initialize(target).hover();
            views.push(view);
            if (compact) {
              const observer = new ResizeObserver(() => {
                if (current !== generation) return;
                const width = Math.max(minWidth, target.clientWidth) - spec.padding.left - spec.padding.right;
                if (view.width() === width) return;
                void view.width(width).runAsync().catch(error => {
                  if (current !== generation) return;
                  rangeStatus.setAttribute("role", "alert");
                  rangeStatus.textContent = `Chart resize failed: ${error.message}`;
                });
              });
              observer.observe(target);
              views.push({ finalize() { observer.disconnect(); } });
            }
            view.addSignalListener("selected_run", (_name, sample) => { if (sample) inspect(sample); });
          // Change only the axis window: never refit density or recompute summaries.
          const updateRange = async () => {
            await view.signal("central_range", range.value === "central").runAsync();
            if (current !== generation) return;
            const [low, high] = view.scale("value").domain();
            const ticks = view.scale("value").ticks(6).filter(value => !isTurns || Number.isInteger(value));
            await view.signal("value_ticks", ticks).signal("value_labels",
              Object.fromEntries(ticks.map(value => [value, compactMetric(value)]))).runAsync();
            target.dataset.valueDomain = JSON.stringify([low, high]);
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
        } else block.append(node("p", `No recorded ${measurement} measurements for this selection. Missing values are not zero.`, "notice"));
        distributionDetails.append(profileTable(["Profile", "n / population", isTurns ? "Missing history" : "Missing", ...(partialRuns ? ["Partial"] : []), isTurns ? "Invalid history" : "Invalid",
          ...(isTurns ? ["Not reached", "Mean"] : []), "Min", "Q1", "Median", "Q3", "Max", "Whiskers", "Tail samples", "Density"],
          summaries, item => [item.profile_label, `${item.n} / ${item.population}`, item.missing, ...(partialRuns ? [item.partial ?? 0] : []), item.invalid,
            ...(isTurns ? [item.not_reached, metricValue(item.mean, definition.unit)] : []),
            ...[item.min, item.q1, item.median, item.q3, item.max].map(value => metricValue(value, definition.unit)),
            item.n ? (() => { const span = node("span"); span.append(metricValue(item.whisker_low, definition.unit),
              "–", metricValue(item.whisker_high, definition.unit)); return span; })() : "—",
            item.outlier_sample_ids.length, item.n > 0 && item.n < 10 ? `${item.density_state}; small n` : item.density_state],
          isTurns ? "Observed-completion descriptive statistics; not-reached and unavailable histories remain explicit"
            : `${definition.label}: complete descriptive statistics; no samples excluded`));
        const details = node("details");
        details.append(node("summary", "Every run, missing value and source field"));
        details.append(profileTable(["Profile", "Run", definition.unit, "State / reason", "Original source field", "Evidence"],
          samples, sample => {
            const button = node("button", "Inspect run");
            button.type = "button";
            button.addEventListener("click", () => inspect(sample));
            const originalProfile = isTurns ? sample.original_profile_id : aggregation.originalSamples.get(sample.id)?.profile_id;
            if (!originalProfile) throw new Error(`Missing original metric owner ${sample.id}`);
            const source = node("div");
            source.append(node("code", sample.source_path));
            if (isTurns) {
              const history = node("details");
              history.append(node("summary", "Recorded overall gate history"), readableEvidence(sample.source_value));
              if (sample.first_pass_source_path) history.append(node("code", sample.first_pass_source_path));
              source.append(history);
            }
            return [aggregation.enabled ? `${profileLabel(sample.profile_id)} / ${originalProfile}` : profileLabel(sample.profile_id), sample.run_id,
              metricValue(sample.value, definition.unit), sample.reason ?? sample.state, source, button];
          }, `${definition.label}: every retained run metric and evidence association`));
        distributionDetails.append(details);
        block.append(distributionDetails);
      }
    } else metricSection.append(node("p", "Run-metric data is not packaged; refresh prepared data to enable these plots.", "notice"));
  }

  /** Coverage-linked records and findings can be inspected across scenarios without pooling comparisons. */
  async function renderRecords({ report, aggregation, members, profileLabel, profileTable, chart, current },
    { section, matchesScenario, cohortLabel, baselineOriginals, populateOptions }) {
    const behaviors = section("behavior", "04 / Behaviors & compatible cohorts", "Prevalence = observed / (observed + negative). Missing and non-positive states remain available in coverage and evidence. Undirected frequencies are differences, never lift.");
    const behaviorRows = report.comparisons.filter(item => matchesScenario(item.scenario_id) && item.kind === "taxonomy" &&
      (!profile.value || item.profile_id === profile.value) && (!behavior.value || item.metric_key === behavior.value));
    for (const reason of new Set(behaviorRows.map(item => item.measurement_limitation).filter(Boolean))) {
      behaviors.append(node("p", reason, "notice"));
    }
    await chart(behaviors, behaviorRows.filter(item => item.denominator > 0).map(item => ({
      ...item, cohort: cohortLabel(item.scenario_id, `${profileLabel(item.profile_id)} / ${item.label}`),
      prevalence: 100 * item.numerator / item.denominator, annotation: rate(item),
    })), { x: "prevalence", label: "cohort", title: "Taxonomy behavior prevalence (%)", profiles: true,
      directionNote: "Use each behavior's configured preference in the table; prevalence is not task success." });
    if (current !== generation) return;
    behaviors.append(profileTable(["Profile / behavior", "Observed / assessed", "Selected trajectories", "Direction", "Delta", "Interpretation"],
      behaviorRows, item => [cohortLabel(item.scenario_id, `${profileLabel(item.profile_id)} / ${item.label}`), rate(item), item.population, item.direction, delta(item),
        item.not_comparable_reason ? `${item.verdict} · ${item.not_comparable_reason}` : item.verdict], "Taxonomy behavior prevalence and baseline comparisons"));
    const allDetails = node("details");
    allDetails.append(node("summary", "Every imported criterion and gate comparison"));
    const allComparisons = report.comparisons.filter(item => matchesScenario(item.scenario_id) && item.kind !== "taxonomy" && (!profile.value || item.profile_id === profile.value));
    allDetails.append(profileTable(["Profile", "Kind", "Measurement", "Profile", "Baseline", "Delta", "Verdict"],
      allComparisons, item => [cohortLabel(item.scenario_id, profileLabel(item.profile_id)), item.kind, item.label, rate(item), rate(item.baseline), delta(item), item.verdict], "Full criteria/gate comparisons; no averages"));
    behaviors.append(allDetails);

    const sources = section("sources", "05 / Source attribution", "Attribution is derived only from validated taxonomy occurrence evidence and normalized available_sources, not legacy AI conclusions.");
    const baselineSources = node("details", undefined, "baseline-sources");
    baselineSources.id = "baseline-sources";
    baselineSources.append(node("summary", "Baseline reference & contributing profile versions"),
      node("p", aggregation.enabled
        ? "The original exact profile selects the baseline product-surface group, not an exclusive revision. This reference includes all retained versions below; chart filters do not change its membership."
        : "Exact-version mode uses only the originally selected profile as its reference."),
      node("p", `Originally selected profile: ${sourceReport.baseline_profile_id}`, "muted"),
      table(["Original profile", "Exact identity", report.imported_results.kind === "scope-attempts" ? "Attempts" : "Runs"],
        sourceReport.profiles.filter(profile => baselineOriginals.includes(profile.id)).map(profile => [
          profile.label, profile.id, new Set(sourceReport.members.filter(member => member.run.profile.id === profile.id)
            .map(member => member.run.id)).size,
        ]), "Full-report baseline membership, independent of filters"));
    sources.append(baselineSources);
    const sourceRows = report.aggregates.groups.filter(group => matchesScenario(group.scenario.id) && (!profile.value || group.profile.id === profile.value)).flatMap(group =>
      group.behaviors.filter(item => !behavior.value || item.element_id === behavior.value).flatMap(item =>
        item.sources.map(source => ({
          profile_id: group.profile.id,
          element_id: item.element_id,
          label: cohortLabel(group.scenario.id, `${profileLabel(group.profile.id)} / ${item.label} / ${source.source.label ?? source.source.id}`),
          count: source.occurrences, runs: source.distinct_runs, evidence: source.evidence,
        }))));
    await chart(sources, sourceRows.map(item => ({ ...item, annotation: `${item.count} occurrences` })), { x: "count", label: "label", title: "Attributed taxonomy occurrences", profiles: true,
      directionNote: "More attributed occurrences do not inherently mean better or worse behavior." });
    if (current !== generation) return;
    sources.append(profileTable(["Profile / behavior / source", "Occurrences", "Distinct trajectories", "Evidence references"],
      sourceRows, item => [item.label, item.count, item.runs, JSON.stringify(item.evidence)], "Source attribution with exact contributing references"));

    const evidence = section("evidence", "06 / Findings & evidence", "Choose a finding. Read the evaluator’s recorded explanation, then inspect the cited source. An observed behavior is not a task outcome; citation validation does not establish semantic truth.");
    const workspace = node("div", undefined, "findings-workspace");
    const indexPanel = node("div", undefined, "findings-index");
    const findingFilters = node("div", undefined, "finding-filters");
    const searchLabel = node("label", "Search findings");
    const search = node("input");
    search.type = "search";
    search.setAttribute("aria-label", "Search findings");
    search.placeholder = "Behavior, explanation or attempt…";
    search.value = findingSearch;
    searchLabel.append(search);
    const verdictLabel = node("label", "Finding verdict");
    const verdict = node("select");
    verdict.setAttribute("aria-label", "Finding verdict");
    for (const [value, label] of [["", "All verdicts"], ["Observed", "Observed"], ["Not observed", "Not observed"],
      ["indeterminate", "Indeterminate"], ["inapplicable", "Inapplicable"], ["Evaluation failed", "Evaluation failed"]]) {
      const option = node("option", label);
      option.value = value;
      verdict.append(option);
    }
    verdict.value = findingVerdictFilter;
    verdictLabel.append(verdict);
    const picker = node("select");
    picker.setAttribute("aria-label", "Evidence trajectory");
    populateOptions(picker, members, member => member.run.profile.id,
      member => {
        const original = aggregation.originalMembers.get(member.id);
        return [member.id, cohortLabel(member.run.scenario.id, `${aggregation.enabled ? aggregation.projection.identity(original.run.profile.id).exactLabel : profileLabel(member.run.profile.id)} / ${member.run.id} / ${member.id}`)];
      }, "All selected trajectories", true);
    if (focusEvidence && members.some(member => member.id === selectedMemberId)) evidenceMemberFilter = selectedMemberId;
    picker.value = members.some(member => member.id === evidenceMemberFilter) ? evidenceMemberFilter : "";
    const trajectoryLabel = node("label", "Trajectory");
    trajectoryLabel.append(picker);
    findingFilters.append(searchLabel, verdictLabel, trajectoryLabel);
    const findingCount = node("p", undefined, "finding-count muted");
    findingCount.setAttribute("aria-live", "polite");
    const findingList = node("div", undefined, "finding-list");
    findingList.setAttribute("role", "group");
    findingList.setAttribute("aria-label", "Matching findings; use arrow keys to navigate");
    indexPanel.append(findingFilters, findingCount, findingList);
    const evidenceBody = node("div", undefined, "finding-reader");
    workspace.append(indexPanel, evidenceBody);
    evidence.append(workspace);
    const evidenceDetails = (parent, title, open = false) => {
      const block = node("details");
      block.open = open;
      block.append(node("summary", title));
      parent.append(block);
      return block;
    };
    function showEvidence(record, explicitMember) {
      evidenceBody.replaceChildren();
      const member = members.find(item => item.id === (record?.member_id ?? explicitMember));
      if (!member) {
        evidenceBody.append(node("p", "No findings match these filters. Missing evaluations are not negative assessments; inspect coverage or choose a trajectory.", "empty-state"));
        return;
      }
      selectedMemberId = member.id;
      const original = aggregation.originalMembers.get(member.id);
      const identity = node("p", aggregation.enabled
        ? `${profileLabel(member.run.profile.id)} / Original profile: ${aggregation.projection.identity(original.run.profile.id).exactLabel}`
        : profileLabel(member.run.profile.id), "evidence-profile");
      identity.dataset.profileId = original.run.profile.id;
      evidenceBody.append(identity, node("p", cohortLabel(member.run.scenario.id, `Attempt ${member.run.id} · ${member.input_state}`), "finding-attempt muted"));
      const stepBlocks = new Map();
      let trajectoryContext;
      if (record) {
        const evaluation = record.evaluation;
        const result = evaluation.result;
        const definition = report.taxonomy.elements.find(element => element.id === evaluation.element.id);
        const explanation = findingExplanation(result);
        const block = node("article", undefined, "evaluation");
        block.id = record.id;
        block.tabIndex = -1;
        const heading = node("div", undefined, "finding-heading");
        heading.append(node("h3", evaluation.element.label), node("span", findingVerdict(evaluation), "finding-state"));
        block.append(heading);
        if (definition?.description) block.append(node("p", definition.description, "behavior-definition muted"));
        block.append(node("h4", "Evaluator explanation"),
          node("p", explanation.text, explanation.recorded ? "finding-explanation" : "finding-explanation explanation-missing"));
        if (!explanation.recorded) block.append(node("p", "Evidence roles below identify what was cited, not why the evaluator reached its verdict.", "muted"));
        if (evaluation.error) block.append(readableEvidence(evaluation.error));
        if (result) {
          const observations = Object.fromEntries(Object.entries(result).filter(([key]) =>
            !["state", "observed", "occurrences", "reason"].includes(key)));
          if (Object.keys(observations).length) evidenceDetails(block, "Other recorded assessment fields").append(readableEvidence(observations));
          for (const [index, occurrence] of (result.occurrences ?? []).entries()) {
            const observations = Object.fromEntries(Object.entries(occurrence).filter(([key]) => key !== "evidence"));
            if (Object.keys(observations).length) evidenceDetails(block, `Occurrence ${index + 1} · other recorded fields`).append(readableEvidence(observations));
          }
        }
        evidenceBody.append(block);
        const occurrences = [...new Set(record.resolved_evidence.map(reference => reference.occurrence))];
        for (const occurrence of occurrences) {
          block.append(node("h4", `Cited evidence · occurrence ${occurrence + 1}`));
          const pair = node("div", undefined, "evidence-pair");
          for (const reference of record.resolved_evidence.filter(item => item.occurrence === occurrence)) {
            const citation = node("div", undefined, "evidence-citation");
            citation.append(node("h5", evidenceRoleLabel(reference.role)));
            const role = definition?.evidence_roles?.[reference.role]?.description;
            if (role) citation.append(node("p", role, "muted"));
            const match = reference.path.match(/^\$(?:\.steps|\["steps"\])\[(\d+)\]/);
            const index = match ? Number(match[1]) : undefined;
            const step = index === undefined ? undefined : member.evidence?.steps[index];
            citation.append(sourceEvidence(reference.node));
            const source = evidenceDetails(citation, "Citation and nearby trajectory context");
            source.append(node("code", `${reference.role} · ${reference.path}`));
            if (step) {
              const jump = node("button", `Step ${index + 1} · ${step.source ?? "recorded source"}${step.timestamp ? ` · ${step.timestamp}` : ""}`);
              jump.type = "button";
              jump.addEventListener("click", () => {
                const target = stepBlocks.get(index);
                trajectoryContext.open = true;
                target.open = true;
                target.querySelector("summary").focus();
                target.scrollIntoView({ block: "start" });
              });
              source.append(jump);
            }
            pair.append(citation);
          }
          block.append(pair);
        }
        const provenance = evidenceDetails(block, "Assessment identity, evaluator execution and provenance");
        provenance.append(node("p", `Evaluator execution: ${evaluation.status} · assessment state: ${result?.state ?? "no result"}. This is not coding-task success or confidence.`),
          node("code", record.id), readableEvidence({ input: evaluation.input, taxonomy: evaluation.taxonomy,
            implementation: evaluation.implementation }));
        const raw = evidenceDetails(block, "Exact assessment JSON");
        raw.addEventListener("toggle", () => {
          if (raw.open && raw.childElementCount === 1) raw.append(node("pre", JSON.stringify(evaluation, null, 2)));
        });
        const permalink = node("a", "Link to this finding");
        permalink.href = `#${record.id}`;
        block.append(permalink);
      } else {
        evidenceBody.append(node("p", "No retained assessment matches this trajectory and the current filters. Missing is not a negative finding.", "empty-state"));
      }
      const coverage = evidenceDetails(evidenceBody, `Trajectory coverage · ${member.coverage.filter(item => item.evaluation_id).length}/${member.coverage.length} assessment records retained`);
      coverage.append(table(["Element", "State", "Retained evaluation"], member.coverage.filter(item => !behavior.value || item.element_id === behavior.value)
        .map(item => [item.element_id, item.state, item.evaluation_id ?? "No evaluation exists"]), "Selected trajectory evaluation coverage"));
      const imported = sourceReport.imported_results.runs.find(run => run.id === member.run.id);
      if (imported) {
        const block = evidenceDetails(evidenceBody, report.imported_results.kind === "scope-attempts"
          ? "Imported attempt criteria and gates (not taxonomy assessments)"
          : "Imported legacy criteria and gates (not taxonomy assessments)");
        block.append(node("p", `Recorded attempt/run status: ${imported.status}`),
          table(["Kind", "Measurement", "Stored verdict", "Stored reason"], [
            ...Object.entries(imported.gates).map(([key, value]) => ["Gate", key, value.status, value.reason ?? "Not recorded"]),
            ...Object.entries(imported.criteria).map(([key, value]) => ["Criterion", key, value.result, value.reason ?? "Not recorded"]),
          ], "Imported structured verdicts, distinct from taxonomy findings"));
      }
      for (const failure of report.failure_records ?? []) {
        if (failure.member_id === member.id) evidenceDetails(evidenceBody, `Persisted root failure · ${failure.id}`, true)
          .append(readableEvidence(failure.failure));
      }
      if (member.input_error) evidenceDetails(evidenceBody, "Input normalization failure", true)
        .append(readableEvidence({ error: member.input_error, diagnostic: member.diagnostic }));
      trajectoryContext = evidenceDetails(evidenceBody, `Full trajectory context · ${member.evidence?.steps.length ?? 0} retained ATIF steps`);
      for (const [index, step] of (member.evidence?.steps ?? []).entries()) {
        const block = evidenceDetails(trajectoryContext, `Step ${index + 1} · ${step.source ?? step.role ?? "trajectory evidence"} · ATIF step ${step.step_id ?? "not recorded"}${step.timestamp ? ` · ${step.timestamp}` : ""}`);
        block.className = "trajectory-step";
        stepBlocks.set(index, block);
        block.addEventListener("toggle", () => {
          if (block.open && block.childElementCount === 1) block.append(sourceEvidence(step));
        });
      }
      evidenceDetails(evidenceBody, "Input identity and normalization provenance").append(
        readableEvidence({ source: member.source, identity: member.identity, origin: member.origin, provenance: member.provenance }));
    }
    function updateFindings() {
      findingSearch = search.value;
      findingVerdictFilter = verdict.value;
      evidenceMemberFilter = picker.value;
      const memberIds = new Set(members.map(member => member.id));
      const matchesSearch = record => !findingSearch || `${record.id} ${record.member_id} ${record.evaluation.element.label} ${profileLabel(members.find(member => member.id === record.member_id).run.profile.id)} ${record.evaluation.result?.reason ?? ""}`
        .toLocaleLowerCase().includes(findingSearch.toLocaleLowerCase());
      if (focusEvidence && findingSearch) {
        const target = report.evaluations.find(record => record.id === selectedEvaluationId && memberIds.has(record.member_id));
        if (target && !matchesSearch(target)) findingSearch = search.value = "";
      }
      const records = report.evaluations.filter(record => memberIds.has(record.member_id) &&
        (!picker.value || record.member_id === picker.value) &&
        (!behavior.value || record.evaluation.element.id === behavior.value) &&
        (!verdict.value || findingVerdict(record.evaluation) === verdict.value) &&
        matchesSearch(record));
      findingCount.textContent = `${exactMetric(records.length)} matching findings · ${members.length} selected trajectory slots. Missing evaluations are shown in coverage, never as negative findings.`;
      findingList.replaceChildren();
      const selected = records.find(record => record.id === selectedEvaluationId) ?? records[0];
      selectedEvaluationId = selected?.id;
      const choose = (record, updateHash) => {
        selectedEvaluationId = record.id;
        for (const button of findingList.querySelectorAll("button")) {
          const active = button.dataset.evaluationId === record.id;
          button.setAttribute("aria-pressed", String(active));
          button.tabIndex = active ? 0 : -1;
        }
        showEvidence(record);
        if (updateHash) {
          if (environment?.embedded) environment.onFindingChange?.(record.id);
          else history.replaceState(history.state, "", `#${encodeURIComponent(record.id)}`);
        }
      };
      for (const record of records) {
        const member = members.find(member => member.id === record.member_id);
        const button = node("button", undefined, "finding-select");
        button.type = "button";
        button.dataset.evaluationId = record.id;
        button.append(node("strong", record.evaluation.element.label),
          node("span", findingVerdict(record.evaluation), "finding-list-verdict"),
          node("small", `${profileLabel(member.run.profile.id)} · ${record.id}`, "muted"));
        button.addEventListener("click", () => choose(record, true));
        findingList.append(button);
      }
      findingList.onkeydown = event => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        const buttons = [...findingList.querySelectorAll("button")];
        if (!buttons.length) return;
        event.preventDefault();
        const current = buttons.findIndex(button => button.getAttribute("aria-pressed") === "true");
        const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
          : Math.max(0, Math.min(buttons.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)));
        buttons[next].click();
        buttons[next].focus();
      };
      if (selected) choose(selected, false);
      else showEvidence(undefined, picker.value || selectedMemberId || members[0]?.id);
    }
    search.addEventListener("input", updateFindings);
    verdict.addEventListener("change", updateFindings);
    picker.addEventListener("change", () => { selectedEvaluationId = undefined; updateFindings(); });
    updateFindings();
    if (focusEvidence || (initialFindingFocus && initialFinding?.id === selectedEvaluationId)) {
      const selected = evidenceBody.querySelector(".evaluation");
      if (focusEvidence) selected?.scrollIntoView({ block: "start" });
      focusEvidence = false;
      initialFindingFocus = false;
      selected?.focus({ preventScroll: true });
    }
    evidenceDetails(evidence, "Complete filtered manifest · every selected trajectory, including missing inputs").append(
      profileTable(["Packaged member", "Run", "Profile", "Input state", "Evaluation records"], members, member => [
      member.id, member.run.id, aggregation.enabled
        ? `${profileLabel(member.run.profile.id)} / ${aggregation.originalMembers.get(member.id).run.profile.id}` : profileLabel(member.run.profile.id), member.input_state,
      report.evaluations.filter(record => record.member_id === member.id).map(record => record.id).join(", ") || "Missing",
    ], "Complete filtered manifest (no sampling)", member => member.run.profile.id));
    const methodology = section("methodology", "07 / Methodology, definitions & provenance", report.analysis
      ? "Measurements are deterministic. AI commentary describes the full frozen snapshot; chart filters and rebuilding never perform inference. Inspect recorded generation and retrieval provenance in report.json."
      : "Deterministic report without AI commentary. Chart filters and rebuilding never perform inference.");
    methodology.append(table(["Definition", "Contract"], Object.entries(report.methodology), "Measurement definitions"));
    const provenance = node("pre", JSON.stringify({
      schema_version: report.schema_version, taxonomy: report.taxonomy, provenance: report.provenance,
      failures: report.failures, baseline_profile_id: sourceReport.baseline_profile_id,
      ...(aggregation.enabled ? { pooled_reference_group: report.baseline_profile_id } : {}),
    }, null, 2));
    const provenanceDetails = node("details");
    provenanceDetails.append(node("summary", "Pinned taxonomy, source inventory and complete provenance"), provenance);
    methodology.append(provenanceDetails);
    const download = node("a", "Download authoritative complete report JSON");
    const blob = URL.createObjectURL(new Blob([JSON.stringify(sourceReport)], { type: "application/json" }));
    download.href = blob;
    download.download = "report.json";
    methodology.append(download);
    views.push({ finalize() { URL.revokeObjectURL(blob); } });
  }
  function refresh() {
    // Native toggle events are queued: read live state before replacing controls.
    const comparisonPanel = content.querySelector(".comparison-details");
    if (comparisonPanel) comparisonDetailsOpen = comparisonPanel.open;
    void render().catch(error => {
      content.replaceChildren(node("p", `Report render failed: ${error.message}`, "notice"));
    });
  }
  for (const input of [scenario, profile, behavior, aggregateVersions]) input.addEventListener("change", refresh);
  const navigateFinding = id => {
    const target = typeof id === "string" ? id : globalThis.location?.hash.slice(1);
    const record = sourceReport.evaluations.find(record => record.id === target);
    if (!record) return;
    const member = sourceReport.members.find(member => member.id === record.member_id);
    if (!member) return;
    scenario.value = member.run.scenario.id;
    const targetProfile = groupingWasEnabled
      ? reportProfilePresentation(sourceReport, true).identity(member.run.profile.id).group.id : member.run.profile.id;
    if (profile.value && profile.value !== targetProfile) profile.value = "";
    if (behavior.value && behavior.value !== record.evaluation.element.id) behavior.value = "";
    if (findingVerdictFilter && findingVerdictFilter !== findingVerdict(record.evaluation)) findingVerdictFilter = "";
    selectedEvaluationId = record.id;
    selectedMemberId = record.member_id;
    evidenceMemberFilter = record.member_id;
    focusEvidence = true;
    refresh();
  };
  const navigateSection = event => {
    const link = event.target.closest?.('a[href^="#"]');
    if (!link || !surface.contains(link)) return;
    event.preventDefault();
    const id = decodeURIComponent(link.getAttribute("href").slice(1));
    if (sourceReport.evaluations.some(record => record.id === id)) {
      navigateFinding(id);
      environment.onFindingChange?.(id);
    } else {
      const target = [...surface.querySelectorAll("[id]")].find(element => element.id === id);
      target?.scrollIntoView({ block: "start" });
    }
  };
  const unsubscribeFinding = environment?.subscribeFinding?.(navigateFinding);
  const unsubscribeTheme = environment?.subscribeTheme?.(refresh);
  if (environment?.embedded) surface.addEventListener("click", navigateSection);
  else globalThis.addEventListener("hashchange", navigateFinding);
  const dispose = () => {
    ++generation;
    globalThis.removeEventListener("hashchange", navigateFinding);
    surface.removeEventListener("click", navigateSection);
    environment?.signal.removeEventListener("abort", dispose);
    unsubscribeFinding?.();
    unsubscribeTheme?.();
    for (const view of views) view.finalize();
    views.length = 0;
  };
  environment?.signal.addEventListener("abort", dispose, { once: true });
  if (environment?.signal.aborted) {
    dispose();
    environment.signal.throwIfAborted();
  }
  try {
    await render();
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
