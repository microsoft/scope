// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Command, Option } from "commander";
import { registerExperimentTaxonomyReadout } from "./taxonomy.js";
import EventSource from "eventsource";
import { stringify as stringifyYaml } from "yaml";
import { apiFetch, getApiBasePath, readApiError } from "../utils/api-client.js";
import { requireProjectId } from "../utils/config.js";
import { formatData, isMachineReadable } from "../utils/formatters.js";
import { configureHelp } from "../utils/helpFormatter.js";
import { collectRepeatable } from "../utils/resources.js";
import {
  getDefaultApiUrl,
  normalizeUrl,
  withOutputOption,
  withProjectOption,
} from "../utils/shared.js";
import { errorText, label, successText, value } from "../utils/style.js";
import { printStructuredReport } from "../utils/structured-report.js";
import type { DisplayField, OutputFormat } from "../utils/types.js";
import { formatModelRouting, type ModelRouting } from "shared/model-routing";

interface ExperimentMetadata {
  name: string;
  description?: string;
}

interface ExperimentLifecycle {
  operationId: string;
  phase: "deleting" | "deleted" | "restoring";
  stateVersion: number;
  progress: {
    expectedRequests: number;
    completedRequests: number;
    expectedReports: number;
    completedReports: number;
  };
  blocking: Array<{
    kind: "request" | "report" | "experiment";
    id: string;
    reason: string;
    error?: string;
  }>;
}

interface ExperimentExecution {
  taxonomyOutputs?: { summary: boolean; comparison: boolean };
  taxonomy?: TaxonomyPin;
  baseline?: Baseline;
  experimentExecutionId: string;
  attemptNumber: number;
  version?: number;
  readiness?: string;
  requestCount: number;
  matchingRequestCount?: number;
  requestOffset?: number;
  requests: ExperimentRequestSummary[];
  handlerProgress: JsonRecord;
  reportTemplates: JsonRecord;
  blocking: ExperimentBlocker[];
  report?: {
    reportId: string;
    url: string;
    updatedAt: string;
  };
  createdAt: string;
  updatedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  discardedAt?: string;
  discardReason?: string;
  supersededAt?: string;
  supersededByExperimentExecutionId?: string;
  supersededReason?: "rollover" | "retry" | "membership" | "templates" | "taxonomy" | "baseline";
  archivedAt?: string;
}

interface ExperimentBlocker {
  handlerId: string;
  reason: string;
  requestId?: string;
  runId?: string;
  error?: string;
}

interface ExperimentRequestSummary {
  requestId: string;
  runId: string;
  task?: string;
  status?: string;
  outcome?: string;
  workerType?: string;
  model?: string;
  modelRouting?: ModelRouting;
  observedModels?: string[];
  profileId?: string;
  profileVersionId?: string;
}

interface TaxonomyPin { taxonomyRevisionId: string; ref: string; contentSha256: string }
interface Baseline { profileId: string; profileVersionId: string }

/** Legacy represented versions retain their exact selector even when display metadata is unavailable. */
interface BaselineOption extends Baseline {
  name?: string;
  version?: number;
  createdAt?: string;
}

interface BaselineOptionsPage {
  data: BaselineOption[];
  total: number;
  /** The selected baseline can fall outside this filtered page. */
  baseline?: BaselineOption;
}

interface ExperimentView {
  experimentId: string;
  projectId: string;
  metadata: ExperimentMetadata;
  revision: {
    experimentRevisionId: string;
    revisionNumber: number;
    memberCount: number;
    reportTemplateIds: string[];
    taxonomy?: TaxonomyPin;
    baseline?: Baseline;
    membershipFingerprint?: string;
    definitionFingerprint?: string;
    createdAt?: string;
  };
  execution: ExperimentExecution;
  readiness?: string;
  blocking: ExperimentBlocker[];
  createdRequestIds: string[];
  createdAt: string;
  updatedAt?: string;
  finalizedAt?: string;
  deletedAt?: string;
  lifecycle?: ExperimentLifecycle;
}

interface ExperimentPage {
  items: ExperimentView[];
  nextCursor?: string;
}

interface ExperimentExecutionPage {
  items: ExperimentExecution[];
  nextCursor?: string;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown, name: string): JsonRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid ${name} response from Scope`);
  }
  return value as JsonRecord;
}

function stringField(
  value: JsonRecord,
  key: string,
  name: string,
  optional = false,
): string | undefined {
  const field = value[key];
  if (field === undefined && optional) return undefined;
  if (typeof field !== "string" || field.length === 0) {
    throw new Error(`Invalid ${name}.${key} response from Scope`);
  }
  return field;
}

function numberField(value: JsonRecord, key: string, name: string): number {
  const field = value[key];
  if (typeof field !== "number" || !Number.isFinite(field)) {
    throw new Error(`Invalid ${name}.${key} response from Scope`);
  }
  return field;
}

function selections(item: JsonRecord): { taxonomy?: TaxonomyPin; baseline?: Baseline } {
  const pin = item.taxonomy === undefined ? undefined : asRecord(item.taxonomy, "taxonomy selection");
  const raw = item.baseline ?? pin?.baseline;
  const base = raw === undefined ? undefined : asRecord(raw, "baseline selection");
  return {
    ...(pin && { taxonomy: { taxonomyRevisionId: stringField(pin, "taxonomyRevisionId", "taxonomy")!,
      ref: stringField(pin, "ref", "taxonomy")!, contentSha256: stringField(pin, "contentSha256", "taxonomy")! } }),
    ...(base && { baseline: { profileId: stringField(base, "profileId", "baseline")!,
      profileVersionId: stringField(base, "profileVersionId", "baseline")! } }),
  };
}

function parseBlocker(value: unknown): ExperimentBlocker {
  const blocker = asRecord(value, "experiment blocker");
  return {
    handlerId: stringField(blocker, "handlerId", "experiment blocker")!,
    reason: stringField(blocker, "reason", "experiment blocker")!,
    requestId: stringField(blocker, "requestId", "experiment blocker", true),
    runId: stringField(blocker, "runId", "experiment blocker", true),
    error: stringField(blocker, "error", "experiment blocker", true),
  };
}

function parseRequestSummary(value: unknown): ExperimentRequestSummary {
  const request = asRecord(value, "experiment request");
  const rawModelRouting = request.modelRouting;
  const modelRouting =
    rawModelRouting &&
    typeof rawModelRouting === "object" &&
    (rawModelRouting as Record<string, unknown>).engine === "fusion" &&
    ["standard", "high", "max"].includes(
      String((rawModelRouting as Record<string, unknown>).tier)
    )
      ? (rawModelRouting as ModelRouting)
      : undefined;
  return {
    requestId: stringField(request, "requestId", "experiment request")!,
    runId: stringField(request, "runId", "experiment request")!,
    task: stringField(request, "task", "experiment request", true),
    status: stringField(request, "status", "experiment request", true),
    outcome: stringField(request, "outcome", "experiment request", true),
    workerType: stringField(request, "workerType", "experiment request", true),
    model: stringField(request, "model", "experiment request", true),
    modelRouting,
    observedModels: Array.isArray(request.observedModels)
      ? request.observedModels.filter(
          (model): model is string => typeof model === "string"
        )
      : undefined,
    profileId: stringField(request, "profileId", "experiment request", true),
    profileVersionId: stringField(request, "profileVersionId", "experiment request", true),
  };
}

function parseExecution(value: unknown): ExperimentExecution {
  const execution = asRecord(value, "experiment execution");
  const requests = execution.requests;
  const requestVector = Array.isArray(requests)
    ? { requestCount: requests.length, requests: requests.map(parseRequestSummary) }
    : (() => {
        const payload = requests === undefined
          ? {}
          : asRecord(requests, "experiment requests");
        const entries = Array.isArray(payload.entries)
          ? payload.entries.map(parseRequestSummary)
          : [];
        return {
          requestCount:
            typeof payload.entryCount === "number"
              ? payload.entryCount
              : entries.length,
          requests: entries,
        };
      })();
  const blockingValue = execution.blockers ?? execution.blocking;
  const blocking = Array.isArray(blockingValue)
    ? blockingValue.map(parseBlocker)
    : [];
  const progress = asRecord(
    execution.progress ??
      execution.handlerProgress ??
      execution.handlerSummary ??
      {},
    "experiment handler progress",
  );
  const report = execution.report === undefined
    ? undefined
    : asRecord(execution.report, "experiment report");
  const outputs = execution.taxonomyOutputs === undefined ? undefined : asRecord(execution.taxonomyOutputs, "taxonomy outputs");
  if (outputs && (typeof outputs.summary !== "boolean" || typeof outputs.comparison !== "boolean")) {
    throw new Error("Invalid experiment taxonomy output eligibility");
  }
  return {
    ...(outputs && { taxonomyOutputs: { summary: outputs.summary === true, comparison: outputs.comparison === true } }),
    experimentExecutionId: stringField(
      execution,
      "experimentExecutionId",
      "experiment execution",
    )!,
    attemptNumber: numberField(
      execution,
      "attemptNumber",
      "experiment execution",
    ),
    readiness: stringField(
      execution,
      "readiness",
      "experiment execution",
      true,
    ),
    version:
      typeof execution.version === "number" ? execution.version : undefined,
    requestCount: typeof execution.requestCount === "number" ? execution.requestCount : requestVector.requestCount,
    matchingRequestCount:
      typeof execution.matchingRequestCount === "number"
        ? execution.matchingRequestCount
        : undefined,
    requestOffset: typeof execution.requestOffset === "number" ? execution.requestOffset : undefined,
    requests: requestVector.requests,
    ...selections(execution),
    handlerProgress: progress,
    reportTemplates: asRecord(
      execution.reportTemplates ?? {},
      "experiment report templates",
    ),
    blocking,
    report: report
      ? {
          reportId: stringField(report, "reportId", "experiment report")!,
          url: stringField(report, "url", "experiment report")!,
          updatedAt: stringField(report, "updatedAt", "experiment report")!,
        }
      : undefined,
    createdAt: stringField(
      execution,
      "createdAt",
      "experiment execution",
    )!,
    updatedAt: stringField(execution, "updatedAt", "experiment execution", true),
    startedAt: stringField(execution, "startedAt", "experiment execution", true),
    finishedAt: stringField(execution, "finishedAt", "experiment execution", true),
    discardedAt: stringField(execution, "discardedAt", "experiment execution", true),
    discardReason: stringField(execution, "discardReason", "experiment execution", true),
    supersededAt: stringField(execution, "supersededAt", "experiment execution", true),
    supersededByExperimentExecutionId: stringField(
      execution,
      "supersededByExperimentExecutionId",
      "experiment execution",
      true,
    ),
    supersededReason:
      execution.supersededReason === "rollover" ||
      execution.supersededReason === "retry" ||
      execution.supersededReason === "membership" ||
      execution.supersededReason === "templates" ||
      execution.supersededReason === "taxonomy" || execution.supersededReason === "baseline"
        ? execution.supersededReason
        : undefined,
    archivedAt: stringField(execution, "archivedAt", "experiment execution", true),
  };
}

function parseExperiment(value: unknown): ExperimentView {
  const experiment = asRecord(value, "experiment");
  const metadata = asRecord(experiment.metadata, "experiment metadata");
  const revision = asRecord(experiment.revision, "experiment revision");
  const execution = parseExecution(
    experiment.execution ?? experiment.currentExecution,
  );
  const blockingValue = experiment.blocking ?? execution.blocking;
  const blocking = Array.isArray(blockingValue)
    ? blockingValue.map(parseBlocker)
    : [];
  const createdRequestIds = Array.isArray(experiment.createdRequestIds)
    ? experiment.createdRequestIds.map((id) => {
        if (typeof id !== "string") {
          throw new Error("Invalid experiment.createdRequestIds response from Scope");
        }
        return id;
      })
    : [];
  return {
    experimentId: stringField(experiment, "experimentId", "experiment")!,
    projectId: stringField(experiment, "projectId", "experiment")!,
    metadata: {
      name: stringField(metadata, "name", "experiment metadata")!,
      description: stringField(
        metadata,
        "description",
        "experiment metadata",
        true,
      ),
    },
    revision: {
      ...selections(revision),
      experimentRevisionId: stringField(
        revision,
        "experimentRevisionId",
        "experiment revision",
      )!,
      revisionNumber: numberField(
        revision,
        "revisionNumber",
        "experiment revision",
      ),
      memberCount:
        typeof revision.memberCount === "number"
          ? revision.memberCount
          : execution.requestCount,
      reportTemplateIds: Array.isArray(revision.reportTemplateIds)
        ? revision.reportTemplateIds.filter(
            (id): id is string => typeof id === "string",
          )
        : [],
      membershipFingerprint: stringField(
        revision,
        "membershipFingerprint",
        "experiment revision",
        true,
      ),
      definitionFingerprint: stringField(
        revision,
        "definitionFingerprint",
        "experiment revision",
        true,
      ),
      createdAt: stringField(revision, "createdAt", "experiment revision", true),
    },
    execution,
    readiness:
      stringField(experiment, "readiness", "experiment", true) ??
      execution.readiness,
    blocking,
    createdRequestIds,
    createdAt: stringField(experiment, "createdAt", "experiment")!,
    updatedAt: stringField(experiment, "updatedAt", "experiment", true),
    finalizedAt: stringField(experiment, "finalizedAt", "experiment", true),
    deletedAt: stringField(experiment, "deletedAt", "experiment", true),
    lifecycle:
      experiment.lifecycle === undefined
        ? undefined
        : parseLifecycle(experiment.lifecycle),
  };
}

function parseLifecycle(value: unknown): ExperimentLifecycle {
  const lifecycle = asRecord(value, "experiment lifecycle");
  const progress = asRecord(
    lifecycle.progress,
    "experiment lifecycle progress",
  );
  const phase = stringField(lifecycle, "phase", "experiment lifecycle")!;
  if (
    phase !== "deleting" &&
    phase !== "deleted" &&
    phase !== "restoring"
  ) {
    throw new Error("Invalid experiment lifecycle.phase response from Scope");
  }
  const blocking = lifecycle.blocking;
  if (!Array.isArray(blocking)) {
    throw new Error("Invalid experiment lifecycle.blocking response from Scope");
  }
  return {
    operationId: stringField(
      lifecycle,
      "operationId",
      "experiment lifecycle",
    )!,
    phase,
    stateVersion: numberField(
      lifecycle,
      "stateVersion",
      "experiment lifecycle",
    ),
    progress: {
      expectedRequests: numberField(
        progress,
        "expectedRequests",
        "experiment lifecycle progress",
      ),
      completedRequests: numberField(
        progress,
        "completedRequests",
        "experiment lifecycle progress",
      ),
      expectedReports: numberField(
        progress,
        "expectedReports",
        "experiment lifecycle progress",
      ),
      completedReports: numberField(
        progress,
        "completedReports",
        "experiment lifecycle progress",
      ),
    },
    blocking: blocking.map((item) => {
      const blocker = asRecord(item, "experiment lifecycle blocker");
      const kind = stringField(
        blocker,
        "kind",
        "experiment lifecycle blocker",
      );
      if (kind !== "request" && kind !== "report" && kind !== "experiment") {
        throw new Error("Invalid experiment lifecycle blocker kind");
      }
      return {
        kind,
        id: stringField(blocker, "id", "experiment lifecycle blocker")!,
        reason: stringField(
          blocker,
          "reason",
          "experiment lifecycle blocker",
        )!,
        error: stringField(
          blocker,
          "error",
          "experiment lifecycle blocker",
          true,
        ),
      };
    }),
  };
}

function parsePage(value: unknown): ExperimentPage {
  const page = asRecord(value, "experiment page");
  const items = page.data ?? page.items;
  if (!Array.isArray(items)) {
    throw new Error("Invalid experiment page items response from Scope");
  }
  return {
    items: items.map(parseExperiment),
    nextCursor: stringField(page, "nextCursor", "experiment page", true),
  };
}

function parseExecutionPage(value: unknown): ExperimentExecutionPage {
  const page = asRecord(value, "experiment execution page");
  const items = page.data ?? page.items;
  if (!Array.isArray(items)) {
    throw new Error("Invalid experiment execution page items response from Scope");
  }
  return {
    items: items.map(parseExecution),
    nextCursor: stringField(
      page,
      "nextCursor",
      "experiment execution page",
      true,
    ),
  };
}

async function json(response: Response): Promise<unknown> {
  return response.json() as Promise<unknown>;
}

async function throwApiError(response: Response): Promise<never> {
  const error = await readApiError(response);
  if (error.status === 409) throw new Error(`HTTP 409 Conflict: ${error.message}`);
  throw error;
}

const fields: DisplayField[] = [
  { key: "experimentId", label: "Experiment" },
  {
    key: "metadata",
    label: "Name",
    formatter: (row: JsonRecord) =>
      String((row.metadata as ExperimentMetadata | undefined)?.name ?? ""),
  },
  {
    key: "execution",
    label: "Attempt",
    formatter: (row: JsonRecord) =>
      String((row.execution as ExperimentExecution | undefined)?.attemptNumber ?? ""),
  },
  {
    key: "readiness",
    label: "Status",
    tableFormatter: (row: JsonRecord) =>
      (row.lifecycle as ExperimentLifecycle | undefined)?.phase ??
      String(row.readiness ?? "unknown"),
  },
  {
    key: "revision",
    label: "Runs",
    formatter: (row: JsonRecord) =>
      String(
        (row.revision as ExperimentView["revision"] | undefined)?.memberCount ?? 0,
      ),
  },
  { key: "createdAt", label: "Created" },
];

/** Pass through member-page intent; the API owns bounds and default page size. */
function memberQuery(options: {
  requestLimit?: string;
  requestOffset?: string;
  includeDeleted?: boolean;
  routingEngine?: string[];
  routingTier?: string[];
}): string {
  const params = new URLSearchParams();
  if (options.includeDeleted) params.set("includeDeleted", "true");
  if (options.requestOffset !== undefined) params.set("requestOffset", options.requestOffset);
  if (options.requestLimit !== undefined) params.set("requestLimit", options.requestLimit);
  for (const engine of options.routingEngine ?? []) {
    params.append("routingEngine", engine);
  }
  for (const tier of options.routingTier ?? []) {
    params.append("routingTier", tier);
  }
  return params.size ? `?${params}` : "";
}

/** Keep structured rows in machine output and expose the next offset for interactive use. */
function printMemberDetail(
  item: ExperimentView | ExperimentExecution, execution: ExperimentExecution, summaryFields: DisplayField[], format: OutputFormat,
) {
  if (format === "json" || format === "yaml") {
    console.log(format === "json" ? JSON.stringify([item], null, 2) : stringifyYaml([item]).trimEnd());
    return;
  }
  if (format === "tsv") {
    console.log(formatData([item], [...summaryFields, {
      key: "requests", label: "Members", formatter: () => JSON.stringify(execution.requests),
    }], format));
    return;
  }
  console.log(formatData([item], summaryFields, format));
  if (execution.requests.length) {
    console.log(formatData(execution.requests, [
      { key: "requestId", label: "Request" },
      { key: "runId", label: "Run" },
      {
        key: "model",
        label: "Requested model",
        formatter: (request) =>
          request.modelRouting
            ? formatModelRouting(request.modelRouting)
            : request.model ?? "unknown",
      },
      {
        key: "observedModels",
        label: "Observed models",
        formatter: (request) => request.observedModels?.join(", ") || "unknown",
      },
      { key: "status", label: "Status" },
    ], "table"));
    const next = (execution.requestOffset ?? 0) + execution.requests.length;
    const tableTotal = execution.matchingRequestCount ?? execution.requestCount;
    if (next < tableTotal) console.log(`Next page: --request-offset ${next}`);
  }
}

/** The guard identifies a required current revision, not a historical edit target. */
export function expectedRevisionOption(): Option {
  return new Option("--expected-revision <uuid>", "Require this current Experiment revision (default: look it up before the operation)");
}

interface ExperimentTarget {
  url?: string;
  /** Scope both the optional guard read and the operation to this project. */
  projectId: string;
  experimentId: string;
  /** When supplied, send verbatim without first reading the Experiment. */
  expectedRevision?: string;
}

/** Capture one guard for the entire operation. Never re-read or replay on a conflict. */
async function guardedExperiment({ url, projectId, experimentId, expectedRevision }: ExperimentTarget) {
  const path = `/experiments/${encodeURIComponent(experimentId)}`;
  if (expectedRevision !== undefined) return { path, expectedExperimentRevisionId: expectedRevision };

  const response = await apiFetch(url, `${path}?requestLimit=0`, { projectId });
  if (!response.ok) await throwApiError(response);
  const current = asRecord(await json(response), "experiment");
  return { path, expectedExperimentRevisionId: stringField(asRecord(current.revision, "revision"), "experimentRevisionId", "revision")! };
}

/** Send one membership or selection intent against the captured revision. */
async function writeExperimentChange(
  target: ExperimentTarget, field: "requests" | "taxonomy" | "baseline",
  method: "POST" | "DELETE" | "PUT", intent: JsonRecord,
): Promise<unknown> {
  const { path, expectedExperimentRevisionId } = await guardedExperiment(target);
  const response = await apiFetch(target.url, `${path}/${field}`, {
    method, projectId: target.projectId, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expectedExperimentRevisionId, ...intent }),
  });
  if (!response.ok) await throwApiError(response);
  return json(response);
}

type MembershipChange =
  | { mode: "attach"; requestIds: string[] }
  | { mode: "create"; requests: JsonRecord[] }
  | { requestIds: string[] };

/** Keep newly added IDs separate from the (possibly paginated) entire member vector. */
async function changeExperimentMembership(target: ExperimentTarget, intent: MembershipChange) {
  const adding = "mode" in intent;
  const raw = await writeExperimentChange(target, "requests", adding ? "POST" : "DELETE", intent);
  const result = asRecord(raw, "experiment membership");
  const requestIds = adding ? result.attachedRequestIds ?? result.requestIds : result.detachedRequestIds;
  if (!Array.isArray(requestIds) || !requestIds.every((id): id is string => typeof id === "string")) {
    throw new Error("Invalid experiment membership request IDs");
  }
  return { experiment: parseExperiment(result.experiment), requestIds };
}

const submitGuidance = "To submit new runs, use `scope run submit --experiment <id>` with your run configuration.";

/** Preview unresolved intent without looking up a revision or expanding member configurations. */
function printExperimentPreview(preview: {
  body: JsonRecord;
  expandedRunCount: number;
  attachedRequestCount?: number;
  experimentId?: string;
  revisionLookupAtSubmit?: boolean;
}, format: OutputFormat): void {
  if (format === "json" || format === "yaml") {
    console.log(format === "json" ? JSON.stringify(preview, null, 2) : stringifyYaml(preview).trimEnd());
    return;
  }
  const columns = [
    ...(preview.experimentId ? [{ key: "experimentId", label: "Experiment" }] : []),
    { key: "expandedRunCount", label: "New runs" },
    ...(preview.attachedRequestCount !== undefined ? [{ key: "attachedRequestCount", label: "Existing requests to attach" }] : []),
    ...(preview.revisionLookupAtSubmit ? [{ key: "revisionLookupAtSubmit", label: "Look up revision at submit" }] : []),
    { key: "body", label: "Request body", formatter: () => JSON.stringify(preview.body) },
  ];
  console.log(formatData([preview], columns, format));
}

/**
 * Submit one unexpanded configuration through native membership, never standalone creation.
 * Only interactive receipts return IDs to follow; previews and machine output are complete.
 */
export async function submitExperimentRuns(
  target: ExperimentTarget, request: JsonRecord, dryRun = false, format: OutputFormat = "table",
): Promise<string[] | undefined> {
  const intent = { mode: "create" as const, requests: [request] };
  if (dryRun) {
    const profileCount = 1 + (Array.isArray(request.profileVariations) ? request.profileVariations.length : 0);
    printExperimentPreview({
      experimentId: target.experimentId,
      expandedRunCount: (typeof request.count === "number" ? request.count : 1) * profileCount,
      ...(target.expectedRevision === undefined && { revisionLookupAtSubmit: true }),
      body: { expectedExperimentRevisionId: target.expectedRevision, ...intent },
    }, format);
    return;
  }

  const { experiment, requestIds } = await changeExperimentMembership(target, intent);
  const receipt = {
    experimentId: experiment.experimentId,
    experimentRevisionId: experiment.revision.experimentRevisionId,
    experimentExecutionId: experiment.execution.experimentExecutionId,
    requestIds,
  };
  if (format === "json" || format === "yaml") {
    console.log(format === "json" ? JSON.stringify(receipt, null, 2) : stringifyYaml(receipt).trimEnd());
    return;
  }
  if (format === "tsv") {
    console.log(formatData([receipt], [
      { key: "experimentId", label: "Experiment" },
      { key: "experimentRevisionId", label: "Revision" },
      { key: "experimentExecutionId", label: "Execution" },
      { key: "requestIds", label: "Request IDs", formatter: () => JSON.stringify(requestIds) },
    ], format));
    return;
  }

  console.log(`${successText("Submitted:")} ${requestIds.length} new ${requestIds.length === 1 ? "request" : "requests"}`);
  console.log(`${label("Experiment:")} ${value(receipt.experimentId)}`);
  console.log(`${label("Revision:")} ${value(receipt.experimentRevisionId)} (${value(`r${experiment.revision.revisionNumber}`)})`);
  console.log(`${label("Execution:")} ${value(receipt.experimentExecutionId)}`);
  console.log(`${label("Request IDs:")} ${requestIds.join(", ")}`);
  return requestIds;
}

export function registerExperimentCommands(program: Command): void {
  const experiment = program
    .command("experiment")
    .description("Create and inspect benchmark experiments")
    .action(() => experiment.help());
  configureHelp(experiment);
  registerExperimentTaxonomyReadout(experiment);

  const create = withProjectOption(
    withOutputOption(
      experiment
        .command("create")
        .description("Create an empty Experiment or attach existing standalone requests")
        .showHelpAfterError(submitGuidance)
        .requiredOption("--name <name>", "Experiment name")
        .option("--description <text>", "Experiment description")
        .option("--report-template <id>", "Select a manual Experiment report template (repeatable)", collectRepeatable, [])
        .option("--taxonomy-ref <ref>", "Pin a project-scoped exact taxonomy revision (e.g. ax-taxonomy@r1)")
        .option("--baseline <version-id>", "Exact member profile version ID (e.g. base@1)")
        .option("--empty", "Explicitly create an empty Experiment (the default with no request IDs)")
        .option("--request-id <id>", "Attach an existing standalone request (repeatable)", collectRepeatable, [])
        .option("--dry-run", "Print the run counts and proposed request body without creating the Experiment")
        .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
    ),
  );

  create.action(async (options) => {
    try {
      const projectId = requireProjectId(options.project);
      const metadata: ExperimentMetadata = {
        name: options.name,
        ...(options.description ? { description: options.description } : {}),
      };
      const requestIds = options.requestId as string[];
      if (options.empty && requestIds.length > 0) {
        throw new Error("--empty cannot be combined with --request-id");
      }
      if (!requestIds.length && options.baseline !== undefined) throw new Error("Add runs before selecting a baseline");
      const body = {
        mode: requestIds.length ? "attach" : "empty",
        metadata,
        ...(requestIds.length ? { requestIds } : {}),
        reportTemplateIds: options.reportTemplate as string[],
        ...(options.taxonomyRef && { taxonomyRef: options.taxonomyRef }),
        ...(options.baseline !== undefined && { baseline: options.baseline }),
      };
      if (options.dryRun) {
        printExperimentPreview({
          expandedRunCount: 0,
          attachedRequestCount: requestIds.length,
          body,
        }, options.output);
        return;
      }
      const response = await apiFetch(
        options.url,
        "/experiments",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          projectId,
        },
      );
      if (!response.ok) await throwApiError(response);
      const createResponse = asRecord(await json(response), "experiment create");
      const created = parseExperiment(createResponse.experiment);
      const format = (options.output ?? "table") as OutputFormat;
      if (isMachineReadable(format)) {
        console.log(formatData([created], fields, format));
        return;
      }
      console.log(
        `${successText("Experiment created:")} ${value(created.experimentId)}`,
      );
      console.log(`${label("Name:")} ${value(created.metadata.name)}`);
      console.log(
        `${label("Runs:")} ${value(String(created.revision.memberCount))}`,
      );
      console.log(
        `${label("Execution:")} ${value(created.execution.experimentExecutionId)}`,
      );
    } catch (error) {
      console.error(
        errorText("Error:"),
        error instanceof Error ? error.message : error,
      );
      process.exitCode = 1;
    }
  });

  const membershipAction = (
    command: Command,
    method: "POST" | "DELETE",
    verb: "added" | "removed",
  ) => {
    withProjectOption(
      command
        .argument("<id>", "Experiment ID")
        .addOption(expectedRevisionOption())
        .option(
          "--request-id <id>",
          "Request ID (repeatable)",
          collectRepeatable,
          [],
        )
        .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
    ).action(async (id, options) => {
      try {
        const projectId = requireProjectId(options.project);
        const requestIds = options.requestId as string[];
        if (!requestIds.length) throw new Error(`--request-id is required to ${method === "POST" ? "attach" : "remove"} existing requests`);
        const { experiment: updated, requestIds: ids } = await changeExperimentMembership(
          { url: options.url, projectId, experimentId: id, expectedRevision: options.expectedRevision },
          method === "POST" ? { mode: "attach", requestIds } : { requestIds },
        );
        console.log(
          successText(
            `${ids.length} request${ids.length === 1 ? "" : "s"} ${verb}`,
          ),
        );
        console.log(
          `${label("Revision:")} ${value(updated.revision.experimentRevisionId)} (${value(`r${updated.revision.revisionNumber}`)})`,
        );
        console.log(
          `${label("Execution:")} ${value(updated.execution.experimentExecutionId)}`,
        );
      } catch (error) {
        console.error(
          errorText("Error:"),
          error instanceof Error ? error.message : error,
        );
        process.exitCode = 1;
      }
    });
  };

  membershipAction(
    experiment
      .command("add")
      .alias("move")
      .description("Attach existing standalone requests without submitting new runs")
      .showHelpAfterError(submitGuidance),
    "POST",
    "added",
  );
  membershipAction(
    experiment
      .command("remove")
      .description("Remove requests from an Experiment to standalone status"),
    "DELETE",
    "removed",
  );

  for (const field of ["taxonomy", "baseline"] as const) {
    const edit = withProjectOption(experiment.command(`set-${field} <id>`)
      .description(`Select or change the current Experiment ${field}`)
      .addOption(expectedRevisionOption())
      .option("-u, --url <url>", "API base URL", getDefaultApiUrl()));
    if (field === "taxonomy") edit.requiredOption("--taxonomy-ref <ref>", "Exact taxonomy ref (slug@rN)");
    else edit.requiredOption("--baseline <version-id>", "Exact member profile version ID (e.g. base@1)");
    edit.action(async (id, options) => {
      try {
        const updated = await writeExperimentChange(
          { url: options.url, projectId: requireProjectId(options.project), experimentId: id, expectedRevision: options.expectedRevision },
          field, "PUT", field === "taxonomy" ? { taxonomyRef: options.taxonomyRef } : { baseline: options.baseline },
        );
        console.log(JSON.stringify(updated, null, 2));
      } catch (error) {
        console.error(errorText("Error:"), error instanceof Error ? error.message : error);
        process.exitCode = 1;
      }
    });
  }

  withProjectOption(withOutputOption(experiment.command("baseline-options <id>")
    .description("List exact profile revisions represented in an Experiment")
    .addOption(expectedRevisionOption())
    .option("--search <name>", "Search by profile name")
    .option("--created-from <YYYY-MM-DD>", "First profile revision creation day (UTC, inclusive)")
    .option("--created-to <YYYY-MM-DD>", "Last profile revision creation day (UTC, inclusive)")
    .option("--offset <number>", "Skip this many matching revisions (default: 0)")
    .option("--limit <number>", "Maximum matching revisions (1–100; default: 25)")
    .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
  )).action(async (id: string, options) => {
    try {
      const projectId = requireProjectId(options.project);
      const { path, expectedExperimentRevisionId } = await guardedExperiment({
        url: options.url, projectId, experimentId: id, expectedRevision: options.expectedRevision,
      });
      const params = new URLSearchParams({ expectedExperimentRevisionId });
      for (const key of ["search", "createdFrom", "createdTo", "offset", "limit"]) {
        if (options[key] !== undefined) params.set(key, options[key]);
      }

      const response = await apiFetch(options.url, `${path}/represented-profile-revisions?${params}`, { projectId });
      if (!response.ok) await throwApiError(response);
      const page: BaselineOptionsPage = await response.json();
      const format = options.output as OutputFormat;
      if (format === "json" || format === "yaml") {
        // Keep the guard and total so scripts can safely page or select without a second lookup.
        const result = { expectedExperimentRevisionId, ...page };
        console.log(format === "json" ? JSON.stringify(result, null, 2) : stringifyYaml(result).trimEnd());
        return;
      }
      console.log(formatData(page.data, [
        { key: "name", label: "Profile" }, { key: "version", label: "Revision" },
        { key: "createdAt", label: "Revision created (UTC)" }, { key: "profileVersionId", label: "Exact version ID" },
      ], format));
      if (format === "table") {
        console.log(`Experiment revision: ${expectedExperimentRevisionId} · ${page.total} matching profile revisions`);
        if (page.baseline) console.log(`Current baseline: ${page.baseline.profileVersionId}`);
        const nextOffset = Number(options.offset ?? 0) + page.data.length;
        if (page.data.length && nextOffset < page.total) console.log(`Next page: --offset ${nextOffset} --expected-revision ${expectedExperimentRevisionId}`);
      }
    } catch (error) {
      console.error(errorText("Error:"), error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  });

  withProjectOption(
    experiment
      .command("report-templates")
      .description(
        "Replace manual report-template selection (creates a revision when changed)",
      )
      .argument("<id>", "Experiment ID")
      .requiredOption(
        "--revision <id>",
        "Expected current Experiment revision ID",
      )
      .option(
        "--template <id>",
        "Manual Experiment report template ID (repeatable; omit all to detach)",
        collectRepeatable,
        [],
      )
      .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
  ).action(async (id: string, options) => {
    try {
      const projectId = requireProjectId(options.project);
      const response = await apiFetch(
        options.url,
        `/experiments/${encodeURIComponent(id)}/report-templates`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            expectedExperimentRevisionId: options.revision,
            reportTemplateIds: options.template as string[],
          }),
          projectId,
        },
      );
      if (!response.ok) await throwApiError(response);
      const updated = parseExperiment(await json(response));
      console.log(
        `${successText("Experiment report templates updated:")} ${value(
          updated.revision.reportTemplateIds.join(", ") || "none",
        )}`,
      );
      console.log(
        `${label("Revision:")} ${value(
          updated.revision.experimentRevisionId,
        )} (${value(`r${updated.revision.revisionNumber}`)})`,
      );
    } catch (error) {
      console.error(
        errorText("Error:"),
        error instanceof Error ? error.message : error,
      );
      process.exitCode = 1;
    }
  });

  const lifecycleAction = (
    command: Command,
    method: "DELETE" | "POST",
    pathSuffix: "" | "/restore",
    terminalPhase: "deleted" | "active",
  ) => {
    withProjectOption(
      withOutputOption(
        command
          .argument("<id>", "Experiment ID")
          .option("--no-wait", "Return after the lifecycle operation starts")
          .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
      ),
    ).action(async (id: string, options) => {
      try {
        const projectId = requireProjectId(options.project);
        const response = await apiFetch(
          options.url,
          `/experiments/${encodeURIComponent(id)}${pathSuffix}`,
          { method, projectId },
        );
        if (!response.ok) await throwApiError(response);
        const parseOperation = (body: unknown): ExperimentLifecycle | ExperimentView => {
          const item = asRecord(body, "experiment operation");
          return "phase" in item ? parseLifecycle(item) : parseExperiment(item);
        };
        let state = parseOperation(await json(response));
        while (options.wait !== false && "phase" in state && state.phase !== terminalPhase) {
          if (state.blocking.length > 0) {
            throw new Error(
              `Experiment lifecycle blocked: ${state.blocking
                .map((blocker) =>
                  `${blocker.kind}:${blocker.id} ${blocker.reason}${
                    blocker.error ? ` (${blocker.error})` : ""
                  }`
                )
                .join(", ")}`,
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          const status = await apiFetch(
            options.url,
            `/experiments/${encodeURIComponent(id)}/lifecycle`,
            { projectId },
          );
          if (!status.ok) await throwApiError(status);
          state = parseOperation(await json(status));
        }
        const format = (options.output ?? "table") as OutputFormat;
        if (!("phase" in state)) {
          console.log(formatData([state], fields, format));
          return;
        }
        if (isMachineReadable(format)) {
          console.log(formatData([state], [
            { key: "operationId", label: "Operation" },
            { key: "phase", label: "Phase" },
            { key: "stateVersion", label: "Version" },
          ], format));
          return;
        }
        console.log(`${label("Operation:")} ${value(state.operationId)}`);
        console.log(`${label("Phase:")} ${value(state.phase)}`);
        console.log(
          `${label("Requests:")} ${value(
            `${state.progress.completedRequests}/${state.progress.expectedRequests}`,
          )}`,
        );
        console.log(
          `${label("Reports:")} ${value(
            `${state.progress.completedReports}/${state.progress.expectedReports}`,
          )}`,
        );
      } catch (error) {
        console.error(
          errorText("Error:"),
          error instanceof Error ? error.message : error,
        );
        process.exitCode = 1;
      }
    });
  };

  lifecycleAction(
    experiment
      .command("delete")
      .description("Cascade soft-delete an Experiment and poll its progress"),
    "DELETE",
    "",
    "deleted",
  );
  lifecycleAction(
    experiment
      .command("restore")
      .description("Restore an Experiment cascade and poll its progress"),
    "POST",
    "/restore",
    "active",
  );

  withProjectOption(
    withOutputOption(
      experiment
        .command("status")
        .description("Show Experiment lifecycle progress and blockers")
        .argument("<id>", "Experiment ID")
        .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
    ),
  ).action(async (id: string, options) => {
    try {
      const projectId = requireProjectId(options.project);
      const response = await apiFetch(
        options.url,
        `/experiments/${encodeURIComponent(id)}/lifecycle`,
        { projectId },
      );
      if (!response.ok) await throwApiError(response);
      const body = asRecord(await json(response), "experiment operation");
      if (!("phase" in body)) {
        console.log(formatData([parseExperiment(body)], fields, (options.output ?? "table") as OutputFormat));
        return;
      }
      const state = parseLifecycle(body);
      console.log(
        formatData(
          [state as unknown as JsonRecord],
          [
            { key: "operationId", label: "Operation" },
            { key: "phase", label: "Phase" },
            { key: "stateVersion", label: "Version" },
            {
              key: "progress",
              label: "Requests",
              formatter: (row: JsonRecord) => {
                const progress = row.progress as ExperimentLifecycle["progress"];
                return `${progress.completedRequests}/${progress.expectedRequests}`;
              },
            },
            {
              key: "progress",
              label: "Reports",
              formatter: (row: JsonRecord) => {
                const progress = row.progress as ExperimentLifecycle["progress"];
                return `${progress.completedReports}/${progress.expectedReports}`;
              },
            },
          ],
          (options.output ?? "table") as OutputFormat,
        ),
      );
    } catch (error) {
      console.error(
        errorText("Error:"),
        error instanceof Error ? error.message : error,
      );
      process.exitCode = 1;
    }
  });

  withProjectOption(
    withOutputOption(
      experiment
        .command("list")
        .description("List experiments")
        .option("--cursor <cursor>", "Continue from a list cursor")
        .option("--limit <number>", "Maximum items", Number.parseInt)
        .option("--include-deleted", "Include deleted Experiments")
        .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
    ),
  ).action(async (options) => {
    try {
      const projectId = requireProjectId(options.project);
      const params = new URLSearchParams();
      if (options.cursor) params.set("after", options.cursor);
      if (options.limit) params.set("limit", String(options.limit));
      if (options.includeDeleted) params.set("includeDeleted", "true");
      const response = await apiFetch(
        options.url,
        `/experiments${params.size ? `?${params}` : ""}`,
        { projectId },
      );
      if (!response.ok) await throwApiError(response);
      const page = parsePage(await json(response));
      console.log(
        formatData(
          page.items,
          fields,
          (options.output ?? "table") as OutputFormat,
        ),
      );
      if (page.nextCursor && !isMachineReadable(options.output ?? "table")) {
        console.log(`${label("Next cursor:")} ${value(page.nextCursor)}`);
      }
    } catch (error) {
      console.error(
        errorText("Error:"),
        error instanceof Error ? error.message : error,
      );
      process.exitCode = 1;
    }
  });

  withProjectOption(
    withOutputOption(
      experiment
        .command("get")
        .description("Get an experiment and its current execution")
        .argument("<id>", "Experiment ID")
        .option("--include-deleted", "Include a deleted Experiment")
        .option("--request-offset <number>", "First member position (zero-based)")
        .option("--request-limit <number>", "Maximum member summaries (0–100)")
        .option("--routing-engine <engine...>", "Filter members by requested routing engine")
        .option("--routing-tier <tier...>", "Filter members by requested routing tier")
        .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
    ),
  ).action(async (id: string, options) => {
    try {
      const projectId = requireProjectId(options.project);
      const response = await apiFetch(
        options.url,
        `/experiments/${encodeURIComponent(id)}${memberQuery(options)}`,
        { projectId },
      );
      if (!response.ok) await throwApiError(response);
      const item = parseExperiment(await json(response));
      const format = (options.output ?? "table") as OutputFormat;
      printMemberDetail(item, item.execution, [...fields, {
        key: "experimentExecutionId", label: "Execution ID", formatter: () => item.execution.experimentExecutionId,
      }], format);
    } catch (error) {
      console.error(
        errorText("Error:"),
        error instanceof Error ? error.message : error,
      );
      process.exitCode = 1;
    }
  });

  withProjectOption(
    withOutputOption(
      experiment
        .command("executions")
        .description("List current and historical experiment executions")
        .argument("<id>", "Experiment ID")
        .argument("[executionId]", "Get one exact execution")
        .option("--request-offset <number>", "First member position in an exact execution (zero-based)")
        .option("--request-limit <number>", "Maximum members of the exact execution (0–100)")
        .option("--routing-engine <engine...>", "Filter members by requested routing engine")
        .option("--routing-tier <tier...>", "Filter members by requested routing tier")
        .option("--cursor <cursor>", "Continue from a list cursor")
        .option("--limit <number>", "Maximum items", Number.parseInt)
        .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
    ),
  ).action(async (id: string, executionId: string | undefined, options) => {
    try {
      const projectId = requireProjectId(options.project);
      if (executionId) {
        const response = await apiFetch(
          options.url,
          `/experiments/${encodeURIComponent(id)}/executions/${encodeURIComponent(executionId)}${memberQuery(options)}`,
          { projectId },
        );
        if (!response.ok) await throwApiError(response);
        const item = parseExecution(await json(response));
        printMemberDetail(
          item, item,
          [
            { key: "experimentExecutionId", label: "Execution" },
            { key: "attemptNumber", label: "Attempt" },
            { key: "readiness", label: "Readiness" },
            { key: "requestCount", label: "Runs" },
            { key: "supersededReason", label: "Superseded" },
            { key: "createdAt", label: "Created" },
          ],
          (options.output ?? "table") as OutputFormat,
        );
        return;
      }
      const params = new URLSearchParams();
      if (options.cursor) params.set("after", options.cursor);
      if (options.limit) params.set("limit", String(options.limit));
      const response = await apiFetch(
        options.url,
        `/experiments/${encodeURIComponent(id)}/executions${
          params.size ? `?${params}` : ""
        }`,
        { projectId },
      );
      if (!response.ok) await throwApiError(response);
      const page = parseExecutionPage(await json(response));
      console.log(
        formatData(
          page.items,
          [
            { key: "experimentExecutionId", label: "Execution" },
            { key: "attemptNumber", label: "Attempt" },
            { key: "readiness", label: "Readiness" },
            { key: "requestCount", label: "Runs" },
            { key: "supersededReason", label: "Superseded" },
            { key: "createdAt", label: "Created" },
          ],
          (options.output ?? "table") as OutputFormat,
        ),
      );
    } catch (error) {
      console.error(
        errorText("Error:"),
        error instanceof Error ? error.message : error,
      );
      process.exitCode = 1;
    }
  });

  withProjectOption(
    withOutputOption(
      experiment
        .command("reports")
        .description("List or retrieve reports for one exact experiment execution")
        .argument("<id>", "Experiment ID")
        .argument("<executionId>", "Experiment execution ID")
        .option("--report <reportId>", "Select one report")
        .option("--template <templateId>", "Filter by report template/type")
        .option("--structured", "Print the selected report's structured JSON artifact")
        .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
      ["markdown"],
    ),
  ).action(async (id: string, executionId: string, options) => {
    try {
      const projectId = requireProjectId(options.project);
      const path =
        `/experiments/${encodeURIComponent(id)}/executions/${encodeURIComponent(executionId)}/reports`;
      const response = await apiFetch(options.url, path, { projectId });
      if (!response.ok) await throwApiError(response);
      const reportsValue = await json(response);
      if (!Array.isArray(reportsValue)) {
        throw new Error("Invalid experiment reports response from Scope");
      }
      const reports = reportsValue.map((item) =>
        asRecord(item, "experiment report"),
      ).filter((item) =>
        options.template ? item.templateId === options.template : true
      );
      const selected = options.report
        ? reports.find((item) => item.id === options.report)
        : reports[0];
      if (options.report && !selected) {
        throw new Error(`Report ${options.report} was not found for this execution`);
      }
      if (options.structured) {
        if (!selected) {
          throw new Error("No report is available for this execution");
        }
        const reportId = stringField(selected, "id", "experiment report")!;
        const structuredResponse = await apiFetch(
          options.url,
          `${path}/${encodeURIComponent(reportId)}/structured`,
          { projectId, sensitiveBody: true },
        );
        if (!structuredResponse.ok) await throwApiError(structuredResponse);
        await printStructuredReport(structuredResponse);
        return;
      }
      const format = (options.output ?? "table") as OutputFormat;
      if (format === "markdown") {
        console.log(selected?.content ?? "");
        return;
      }
      console.log(
        formatData(
          options.report && selected ? [selected] : reports,
          [
            { key: "id", label: "Report" },
            { key: "templateId", label: "Type" },
            { key: "reportVersion", label: "Version" },
            { key: "status", label: "Status" },
            {
              key: "reporter",
              label: "Reporter",
              formatter: (row: JsonRecord) =>
                String((row.reporter as JsonRecord | undefined)?.name ?? ""),
            },
            { key: "createdAt", label: "Created" },
            { key: "updatedAt", label: "Updated" },
          ],
          format,
        ),
      );
    } catch (error) {
      console.error(
        errorText("Error:"),
        error instanceof Error ? error.message : error,
      );
      process.exitCode = 1;
    }
  });

  withProjectOption(
    experiment
      .command("report-retry")
      .description(
        "Retry one template report in the same exact Experiment execution",
      )
      .argument("<id>", "Experiment ID")
      .requiredOption("--execution <id>", "Exact Experiment execution ID")
      .requiredOption("--template <id>", "Experiment report template ID")
      .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
  ).action(async (id: string, options) => {
    try {
      const projectId = requireProjectId(options.project);
      const response = await apiFetch(
        options.url,
        `/experiments/${encodeURIComponent(id)}/executions/${encodeURIComponent(options.execution)}/reports/${encodeURIComponent(options.template)}/retry`,
        { method: "POST", projectId },
      );
      if (!response.ok) await throwApiError(response);
      const report = asRecord(await json(response), "experiment report retry");
      console.log(
        `${successText("Experiment report retry queued:")} ${value(
          stringField(report, "id", "experiment report retry")!,
        )}`,
      );
    } catch (error) {
      console.error(
        errorText("Error:"),
        error instanceof Error ? error.message : error,
      );
      process.exitCode = 1;
    }
  });

  withProjectOption(
    experiment
      .command("logs")
      .description("Stream logs for one exact experiment execution")
      .argument("<id>", "Experiment ID")
      .argument("<executionId>", "Experiment execution ID")
      .option("--from-start", "Include historical logs from the beginning", false)
      .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
  ).action(async (id: string, executionId: string, options) => {
    const projectId = requireProjectId(options.project);
    const params = new URLSearchParams({ projectId });
    if (options.fromStart) params.set("fromStart", "true");
    const eventSource = new EventSource(
      `${normalizeUrl(options.url)}${getApiBasePath()}/experiments/${encodeURIComponent(id)}/executions/${encodeURIComponent(executionId)}/logs?${params}`,
    );
    eventSource.onmessage = (event: MessageEvent) => {
      try {
        const log = JSON.parse(event.data) as {
          timestamp: string;
          level: string;
          source?: string;
          message: string;
        };
        const source = log.source ? ` [${log.source}]` : "";
        console.log(
          `${new Date(log.timestamp).toLocaleTimeString()} ${log.level}${source} ${log.message}`,
        );
      } catch {
        console.log(event.data);
      }
    };
    eventSource.addEventListener("done", () => {
      eventSource.close();
      process.exit(0);
    });
    eventSource.addEventListener("timeout", () => {
      eventSource.close();
      process.exit(0);
    });
    eventSource.onerror = () => {
      eventSource.close();
      process.exit(1);
    };
  });

  withProjectOption(
    experiment
      .command("retry")
      .description("Retry the current experiment execution")
      .argument("<id>", "Experiment ID")
      .requiredOption(
        "--execution <id>",
        "Current experiment execution ID",
      )
      .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
  ).action(async (id: string, options) => {
    try {
      const projectId = requireProjectId(options.project);
      const response = await apiFetch(
        options.url,
        `/experiments/${encodeURIComponent(id)}/retry`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            experimentExecutionId: options.execution,
          }),
          projectId,
        },
      );
      if (!response.ok) await throwApiError(response);
      const item = asRecord(await json(response), "experiment retry");
      console.log(
        successText(
          `Experiment retry started: attempt ${numberField(item, "attemptNumber", "experiment retry")} (${stringField(item, "experimentExecutionId", "experiment retry")})`,
        ),
      );
    } catch (error) {
      console.error(
        errorText("Error:"),
        error instanceof Error ? error.message : error,
      );
      process.exitCode = 1;
    }
  });
}
