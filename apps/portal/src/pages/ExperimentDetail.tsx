// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useCallback, useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArchiveRestore,
  ArrowLeft,
  Clock,
  Download,
  Eye,
  RotateCcw,
  Trash2,
  Unlink,
} from "lucide-react";
import {
  Link,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { toast } from "sonner";
import { ExperimentReportCard } from "@/components/ExperimentReportCard";
import { ExperimentRunActions } from "@/components/ExperimentRunActions";
import { ExperimentStatusCard } from "@/components/ExperimentStatusCard";
import { TaxonomyInteractiveReport } from "@/components/TaxonomyInteractiveReport";
import { ShortId } from "@/components/ShortId";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  CustomizeColumnsLink,
  CustomizeColumnsPanel,
  EmbeddedTableBlock,
  useColumnOrder,
  useHiddenColumns,
  type CustomizeColumnsOption,
  type DataTableColumn,
} from "@/components/list-layout";
import {
  RunAttemptCell,
  RunCriteriaCell,
  RunEffortCell,
  RunExtensionsCell,
  RunIdCell,
  RunMcpCell,
  RunModelCell,
  RunOsCell,
  RunOutcomeCell,
  RunPriorityCell,
  RunProfileCell,
  RunSkillsCell,
  RunStatusCell,
  RunTaskCell,
  RunTaxonomyCell,
  RunVersionCell,
  RunWorkerCell,
  RunsTable,
  type RunTableItem,
} from "@/components/runs-table";
import { RunPreviewPanel } from "./RunPreviewPanel";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs";
import { ApiError, api } from "@/lib/api";
import {
  groupExperimentReports,
  resolveExperimentReportSelection,
} from "@/lib/experiment-reports";
import type {
  ExperimentExecutionView,
  ExperimentRequestSummaryView,
  ExperimentView,
} from "@/lib/experiments";
import { experimentDisplayStatus } from "@/lib/experiments";
import { formatDate } from "@/lib/utils";
import type { ReportTemplate } from "@/types";
import { useFeatureFlags } from "@/contexts/FeatureFlagContext";
import { runNavigationState } from "@/lib/run-navigation";
import type { RunOutcome } from "@/types";

const RUN_COLUMN_OPTIONS: CustomizeColumnsOption[] = [
  { id: "requestId", label: "ID", required: true },
  { id: "status", label: "Status" },
  { id: "outcome", label: "Outcome" },
  { id: "taxonomy", label: "Taxonomy" },
  { id: "task", label: "Task" },
  { id: "criteria", label: "Criteria" },
  { id: "worker", label: "Worker" },
  { id: "model", label: "Model" },
  { id: "effort", label: "Effort" },
  { id: "version", label: "Version" },
  { id: "os", label: "OS" },
  { id: "mcp", label: "MCP" },
  { id: "skills", label: "Skills" },
  { id: "extensions", label: "Extensions" },
  { id: "profile", label: "Profile" },
  { id: "priority", label: "Priority" },
  { id: "attempt", label: "Attempt" },
  { id: "runId", label: "Run ID" },
];
const RUN_COLUMN_IDS = RUN_COLUMN_OPTIONS.map((column) => column.id);
const DEFAULT_PAGE_SIZE = 10;

type RunSortColumn = (typeof RUN_COLUMN_IDS)[number];
type SortDirection = "asc" | "desc";
type ExperimentDetailTab = "runs" | "reports" | "processing";

const EXPERIMENT_DETAIL_TABS: ExperimentDetailTab[] = [
  "runs",
  "reports",
  "processing",
];

function handlerStatus(value: unknown): string | undefined {
  if (
    value &&
    typeof value === "object" &&
    "status" in value &&
    typeof value.status === "string"
  ) {
    return value.status;
  }
  return undefined;
}

function handlerError(value: unknown): string | undefined {
  if (
    value &&
    typeof value === "object" &&
    "error" in value &&
    typeof value.error === "string"
  ) {
    return value.error;
  }
  return undefined;
}

function requestSortValue(
  request: ExperimentRequestSummaryView,
  column: RunSortColumn,
): string {
  switch (column) {
    case "requestId":
      return request.requestId;
    case "runId":
      return request.runId;
    case "task":
      return request.task ?? "";
    case "criteria":
      return request.criteria?.join("\u0000") ?? "";
    case "status":
      return request.status ?? "";
    case "outcome":
      return request.outcome ?? "";
    case "taxonomy":
      return request.taxonomyHandler?.status ?? "";
    case "worker":
      return request.workerType ?? "";
    case "model":
      return request.model ?? "";
    case "effort":
      return request.reasoningEffort ?? "";
    case "version":
      return request.agentVersion ?? "";
    case "os":
      return request.os?.platform ?? "";
    case "mcp":
      return request.mcpServers?.join("\u0000") ?? "";
    case "skills":
      return request.skillRevisions?.join("\u0000") ?? "";
    case "extensions":
      return request.extensions?.join("\u0000") ?? "";
    case "profile":
      return request.profileId ?? "";
    case "priority":
      return String(request.priority ?? "");
    case "attempt":
      return String(request.attemptNumber ?? "");
    default:
      return "";
  }
}

function experimentRunStatus(
    status: string | undefined,
  ): RunTableItem["status"] {
    if (!status) return undefined;
    const normalized = status.toLowerCase();
    if (
      normalized === "pending" ||
      normalized === "queued" ||
      normalized === "processing" ||
      normalized === "paused" ||
      normalized === "done" ||
      normalized === "completed" ||
      normalized === "failed" ||
      normalized === "cancelled" ||
      normalized === "deleted" ||
      normalized === "missing"
    ) {
      return normalized;
    }
    return undefined;
  }

function experimentRunOutcome(
    outcome: string | undefined,
  ): RunOutcome | undefined {
    if (outcome === "success") return "succeeded";
    if (outcome === "failure") return "failed";
    if (
      outcome === "succeeded" ||
      outcome === "failed" ||
      outcome === "finished"
    ) {
      return outcome;
    }
    return undefined;
  }

function experimentRunTableItem(
    request: ExperimentRequestSummaryView,
  ): RunTableItem {
    return {
      requestId: request.requestId,
      runId: request.runId,
      task: request.task,
      criteria: request.criteria,
      taskPromptId: request.taskPromptId,
      workerType: request.workerType,
      model: request.model,
      reasoningEffort: request.reasoningEffort,
      agentVersion: request.agentVersion,
      os: request.os,
      mcpServers: request.mcpServers,
      skillRevisions: request.skillRevisions,
      extensions: request.extensions,
      profileId: request.profileId,
      priority: request.priority,
      status: experimentRunStatus(request.status),
      outcome: experimentRunOutcome(request.outcome),
      attemptNumber: request.attemptNumber,
      worker: request.worker,
      lastHeartbeatAt: request.lastHeartbeatAt,
      startedAt: request.startedAt,
      taxonomyHandler: request.taxonomyHandler,
    };
}

function isUnavailableExperimentMember(
  request: ExperimentRequestSummaryView,
): boolean {
  const status = experimentRunStatus(request.status);
  return status === "missing" || status === "deleted";
}

function ExecutionSummary({
  execution,
  current,
}: {
  execution: ExperimentExecutionView;
  current: boolean;
}) {
  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between space-y-0">
        <CardTitle className="text-base">
          Execution attempt {execution.attemptNumber}
        </CardTitle>
        <Badge variant={current ? "default" : "secondary"}>
          {current ? "Current" : "Historical"}
        </Badge>
      </CardHeader>
      <CardContent className="grid gap-3 text-sm sm:grid-cols-4">
        <div>
          <div className="text-muted-foreground">Execution ID</div>
          <ShortId
            id={execution.experimentExecutionId}
            label="experiment execution ID"
          />
        </div>
        <div>
          <div className="text-muted-foreground">Runs</div>
          <div className="font-medium">{execution.requestCount}</div>
        </div>
        <div>
          <div className="text-muted-foreground">Readiness</div>
          <div className="font-medium">{execution.readiness ?? "unknown"}</div>
        </div>
        <div>
          <div className="text-muted-foreground">Created</div>
          <div className="font-medium">{formatDate(execution.createdAt)}</div>
        </div>
        {execution.version !== undefined && (
          <div>
            <div className="text-muted-foreground">Version</div>
            <div className="font-medium">{execution.version}</div>
          </div>
        )}
        {execution.taxonomy && <div>
          <div className="text-muted-foreground">Taxonomy revision</div><div>{execution.taxonomy.ref}</div>
        </div>}
        {execution.baseline && <div>
          <div className="text-muted-foreground">Baseline version</div><div>{execution.baseline.profileVersionId}</div>
        </div>}
        {execution.taxonomy && execution.taxonomyOutputs && <div>
          <div className="text-muted-foreground">Eligible outputs</div>
          <div>{execution.taxonomyOutputs.comparison ? "Summary and comparison" : execution.taxonomyOutputs.summary ? "Summary only" : "Waiting for members"}</div>
        </div>}
        {execution.startedAt && (
          <div>
            <div className="text-muted-foreground">Started</div>
            <div className="font-medium">{formatDate(execution.startedAt)}</div>
          </div>
        )}
        {execution.finishedAt && (
          <div>
            <div className="text-muted-foreground">Finished</div>
            <div className="font-medium">{formatDate(execution.finishedAt)}</div>
          </div>
        )}
        {execution.supersededReason && (
          <div>
            <div className="text-muted-foreground">Superseded by</div>
            <div className="font-medium">{execution.supersededReason}</div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function selectedExperimentView(
  experiment: ExperimentView,
  execution: ExperimentExecutionView,
): ExperimentView {
  const current =
    execution.experimentExecutionId ===
    experiment.execution.experimentExecutionId;
  return {
    ...experiment,
    execution,
    readiness: current
      ? experiment.readiness
      : (execution.readiness ?? "unknown"),
    blocking: current ? experiment.blocking : execution.blocking,
  };
}

function TemplateCategory({
  title,
  templates,
  summaries,
}: {
  title: string;
  templates: ReportTemplate[];
  summaries: Record<string, unknown>;
}) {
  return (
    <div>
      <div className="mb-2 text-sm font-medium">{title}</div>
      {templates.length === 0 ? (
        <p className="text-sm text-muted-foreground">None configured.</p>
      ) : (
        <div className="space-y-2">
          {templates.map((template) => {
            const summary = summaries[template.id];
            const status = handlerStatus(summary);
            const detail =
              summary && typeof summary === "object"
                ? (summary as Record<string, unknown>)
                : undefined;
            const matchingRunCount =
              typeof detail?.matchingRunCount === "number"
                ? detail.matchingRunCount
                : undefined;
            return (
              <div
                key={template.id}
                className="flex flex-wrap items-center gap-2 text-sm"
              >
                <span>{template.name}</span>
                <Badge variant="secondary">v{template.currentVersion}</Badge>
                <Badge variant="outline">{status ?? "not scheduled"}</Badge>
                {matchingRunCount !== undefined && (
                  <span className="text-muted-foreground">
                    {matchingRunCount} matching run
                    {matchingRunCount === 1 ? "" : "s"}
                  </span>
                )}
                {handlerError(summary) && (
                  <span className="text-destructive">{handlerError(summary)}</span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function ExperimentDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { isFeatureEnabledFailClosed } = useFeatureFlags();
  const taxonomeEnabled = isFeatureEnabledFailClosed("taxonome");
  const [searchParams, setSearchParams] = useSearchParams();
  const [selectedRequestIds, setSelectedRequestIds] = useState<Set<string>>(new Set());
  const [removeDialogOpen, setRemoveDialogOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [selectedTemplateIds, setSelectedTemplateIds] = useState<Set<string>>(
    new Set(),
  );
  const selectedExecutionId =
    (searchParams.get("executionId") ?? searchParams.get("execution")) || undefined;
  const selectedReportType = searchParams.get("reportType") ?? undefined;
  const selectedReportId =
    searchParams.get("reportId") ?? searchParams.get("report") ?? undefined;
  const requestedTab = searchParams.get("tab") ?? undefined;
  const [customizingColumns, setCustomizingColumns] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [routingEngines, setRoutingEngines] = useState<string[]>([]);
  const [routingTiers, setRoutingTiers] = useState<string[]>([]);
  const [sortColumn, setSortColumn] =
    useState<RunSortColumn | null>(null);
  const [sortDirection, setSortDirection] =
    useState<SortDirection>("asc");
  const [previewMember, setPreviewMember] =
    useState<ExperimentRequestSummaryView | null>(null);
  const columnVisibility = useHiddenColumns({
    storageKey: "experiment-runs",
    defaultHidden: ["profile", "runId"],
  });
  const columnOrder = useColumnOrder({
    storageKey: "experiment-runs",
    columnIds: RUN_COLUMN_IDS,
  });
  const experimentQuery = useQuery({
    queryKey: ["experiment", id],
    // The selected attempt owns the paged rows. Poll only root metadata here.
    queryFn: () => api.getExperiment(id!, { requestLimit: 0, includeDeleted: true }),
    enabled: Boolean(id),
    refetchInterval: (query) => {
      const readiness = query.state.data?.readiness;
      const phase = query.state.data?.lifecycle?.phase;
      if (phase === "deleting" || phase === "restoring") return 1_000;
      return readiness === "done" ||
        readiness === "failed" ||
        readiness === "blocked"
        ? false
        : 5_000;
    },
  });
  const executionsQuery = useInfiniteQuery({
    queryKey: ["experiment-executions", id],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api.listExperimentExecutions(id!, {
        cursor: pageParam,
        limit: 100,
        includeDeleted: Boolean(experimentQuery.data?.lifecycle),
      }),
    getNextPageParam: page => page.nextCursor,
    enabled: Boolean(id) && experimentQuery.isSuccess,
  });
  const templatesQuery = useQuery({
    queryKey: ["report-templates", "experiment"],
    queryFn: () =>
      api.listReportTemplates({
        subject: "experiment",
        includeDisabled: true,
      }),
  });
  const currentExecutionId =
    experimentQuery.data?.execution.experimentExecutionId;
  const reportExecutionId = selectedExecutionId ?? currentExecutionId;
  const isViewingHistorical =
    Boolean(selectedExecutionId) &&
    selectedExecutionId !== currentExecutionId;
  const activeExecutionId = selectedExecutionId ?? currentExecutionId;
  const runDetailUrl = useCallback((requestId: string, runId?: string) => {
    const params = new URLSearchParams();
    if (runId) params.set("runId", runId);
    if (id) params.set("fromExperiment", id);
    if (activeExecutionId) params.set("executionId", activeExecutionId);
    return `/runs/${encodeURIComponent(requestId)}?${params}`;
  }, [id, activeExecutionId]);
  const selectedExecutionQuery = useQuery({
    queryKey: [
      "experiment-execution",
      id,
      activeExecutionId,
      page,
      pageSize,
      routingEngines,
      routingTiers,
      Boolean(experimentQuery.data?.lifecycle),
    ],
    queryFn: () => api.getExperimentExecution(id!, activeExecutionId!, {
      includeDeleted: Boolean(experimentQuery.data?.lifecycle),
      requestOffset: (page - 1) * pageSize,
      requestLimit: pageSize,
      routingEngine: routingEngines.length ? routingEngines : undefined,
      routingTier: routingTiers.length ? routingTiers : undefined,
    }),
    enabled: Boolean(id && activeExecutionId && experimentQuery.isSuccess),
    refetchInterval: !experimentQuery.data?.lifecycle && !isViewingHistorical && !["done", "failed", "blocked"].includes(experimentQuery.data?.readiness ?? "") ? 5_000 : false,
  });
  const reportsQuery = useQuery({
    queryKey: ["experiment-reports", id, reportExecutionId],
    queryFn: () =>
      api.listExperimentReports(id!, reportExecutionId!, {
        includeDeleted: Boolean(experimentQuery.data?.lifecycle),
      }),
    enabled: Boolean(id && reportExecutionId),
    refetchInterval: (query) => {
      const reports = query.state.data;
      if (
        reports &&
        reports.length > 0 &&
        reports.every(
          (report) =>
            report.status === "completed" || report.status === "failed",
        )
      ) {
        return false;
      }
      return 5_000;
    },
  });
  const retryTaxonomyReadout = useMutation({
    mutationFn: () => api.retryTaxonomyReadout(id!),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["experiment-taxonomy-readout", id],
      });
      toast.success("Taxonome readout queued");
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "Readout failed"),
  });
  const retry = useMutation({
    mutationFn: () =>
      api.retryExperiment(
        experimentQuery.data!.experimentId,
        experimentQuery.data!.execution.experimentExecutionId,
      ),
    onSuccess: () => {
      toast.success("Experiment processing restarted");
      void queryClient.invalidateQueries({ queryKey: ["experiment", id] });
      void queryClient.invalidateQueries({
        queryKey: ["experiment-executions", id],
      });
      void queryClient.invalidateQueries({
        queryKey: ["experiment-reports", id],
      });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Retry failed");
    },
  });
  const deleteExperiment = useMutation({
    mutationFn: () => api.deleteExperiment(experimentQuery.data!.experimentId),
    onSuccess: () => {
      setDeleteDialogOpen(false);
      toast.success("Experiment deletion started");
      void queryClient.invalidateQueries({ queryKey: ["experiment", id] });
      void queryClient.invalidateQueries({ queryKey: ["experiments"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Delete failed");
    },
  });
  const restoreExperiment = useMutation({
    mutationFn: () => api.restoreExperiment(experimentQuery.data!.experimentId),
    onSuccess: (result) => {
      toast.success("phase" in result ? "Experiment restore started" : "Experiment restored");
      if (!("phase" in result)) queryClient.setQueryData(["experiment", id], result);
      void queryClient.invalidateQueries({ queryKey: ["experiment", id] });
      void queryClient.invalidateQueries({ queryKey: ["experiments"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Restore failed");
    },
  });
  const retryReport = useMutation({
    mutationFn: (templateId: string) =>
      api.retryExperimentReport(
        experimentQuery.data!.experimentId,
        experimentQuery.data!.execution.experimentExecutionId,
        templateId,
      ),
    onSuccess: () => {
      toast.success("Report retry queued");
      void queryClient.invalidateQueries({
        queryKey: ["experiment-reports", id],
      });
      void queryClient.invalidateQueries({ queryKey: ["experiment", id] });
    },
    onError: (error) => {
      toast.error(
        error instanceof Error ? error.message : "Report retry failed",
      );
    },
  });
  const removeMembers = useMutation({
    mutationFn: () =>
      api.updateExperimentRequests("DELETE", experimentQuery.data!.experimentId, {
        expectedExperimentRevisionId:
          experimentQuery.data!.revision.experimentRevisionId,
        requestIds: [...selectedRequestIds],
      }),
    onSuccess: ({ experiment: nextExperiment, detachedRequestIds }) => {
      toast.success(
        `Removed ${detachedRequestIds.length} run${detachedRequestIds.length === 1 ? "" : "s"} · revision ${nextExperiment.revision.revisionNumber}`,
      );
      setSelectedRequestIds(new Set());
      setRemoveDialogOpen(false);
      queryClient.setQueryData(["experiment", id], nextExperiment);
      void queryClient.invalidateQueries({ queryKey: ["experiment-executions", id] });
      void queryClient.invalidateQueries({ queryKey: ["experiments"] });
      void queryClient.invalidateQueries({ queryKey: ["runs"] });
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current);
          next.delete("executionId");
          next.set("tab", "runs");
          next.delete("reportType");
          next.delete("reportId");
          next.delete("report");
          return next;
        },
        { replace: false },
      );
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Runs could not be removed");
    },
  });
  const updateTemplates = useMutation({
    mutationFn: () =>
      api.updateExperimentReportTemplates(experimentQuery.data!.experimentId, {
        expectedExperimentRevisionId:
          experimentQuery.data!.revision.experimentRevisionId,
        reportTemplateIds: [...selectedTemplateIds],
      }),
    onSuccess: (nextExperiment) => {
      toast.success(
        `Report configuration published as revision ${nextExperiment.revision.revisionNumber}`,
      );
      queryClient.setQueryData(["experiment", id], nextExperiment);
      void queryClient.invalidateQueries({
        queryKey: ["experiment-executions", id],
      });
      void queryClient.invalidateQueries({ queryKey: ["experiments"] });
    },
    onError: (error) => {
      toast.error(
        error instanceof Error
          ? error.message
          : "Report configuration could not be updated",
      );
    },
  });

  useEffect(() => {
    setSelectedTemplateIds(
      new Set(experimentQuery.data?.revision.reportTemplateIds ?? []),
    );
  }, [
    experimentQuery.data?.revision.experimentRevisionId,
    experimentQuery.data?.revision.reportTemplateIds,
  ]);
  const manualTemplates = useMemo(
    () =>
      (templatesQuery.data ?? []).filter(
        (template: ReportTemplate) => !template.trigger,
      ),
    [templatesQuery.data],
  );
  const alwaysTemplates = useMemo(
    () =>
      (templatesQuery.data ?? []).filter(
        (template: ReportTemplate) => template.trigger?.type === "always",
      ),
    [templatesQuery.data],
  );
  const linkedTemplates = useMemo(
    () =>
      (templatesQuery.data ?? []).filter(
        (template: ReportTemplate) =>
          template.trigger?.type === "run-report-templates",
      ),
    [templatesQuery.data],
  );

  const attemptOptions = useMemo(() => {
    const byId = new Map<string, ExperimentExecutionView>();
    if (experimentQuery.data?.execution) {
      byId.set(
        experimentQuery.data.execution.experimentExecutionId,
        experimentQuery.data.execution,
      );
    }
    for (const execution of executionsQuery.data?.pages.flatMap(page => page.items) ?? []) {
      byId.set(execution.experimentExecutionId, execution);
    }
    if (selectedExecutionQuery.data) {
      byId.set(
        selectedExecutionQuery.data.experimentExecutionId,
        selectedExecutionQuery.data,
      );
    }
    // The API orders by revision first. Different revisions may each have an attempt 1.
    return [...byId.values()];
  }, [
    executionsQuery.data,
    experimentQuery.data?.execution,
    selectedExecutionQuery.data,
  ]);

  const activeExecution = selectedExecutionQuery.data;
  const repeatedAttempts = useMemo(() => {
    const seen = new Set<number>(), duplicates = new Set<number>();
    for (const { attemptNumber } of attemptOptions) {
      if (seen.has(attemptNumber)) duplicates.add(attemptNumber);
      seen.add(attemptNumber);
    }
    return duplicates;
  }, [attemptOptions]);
  const activeExperiment =
    experimentQuery.data && activeExecution
      ? selectedExperimentView(experimentQuery.data, activeExecution)
      : undefined;
  const reportGroups = useMemo(
    () => groupExperimentReports(reportsQuery.data ?? []),
    [reportsQuery.data],
  );
  const reportSelection = useMemo(
    () =>
      resolveExperimentReportSelection(
        reportGroups,
        selectedReportType,
        selectedReportId,
      ),
    [reportGroups, selectedReportId, selectedReportType],
  );

  const defaultTab: ExperimentDetailTab =
    reportSelection || reportsQuery.isError
    ? "reports"
    : activeExperiment &&
        ["waiting", "processing", "blocked"].includes(
          activeExperiment.readiness ?? "",
        )
      ? "processing"
      : "runs";
  const activeTab: ExperimentDetailTab = EXPERIMENT_DETAIL_TABS.includes(
    requestedTab as ExperimentDetailTab,
  )
    ? (requestedTab as ExperimentDetailTab)
    : defaultTab;

  // Select the execution's own pin, never a later pin from the root Experiment.
  const selectedTaxonomy = activeExecution?.taxonomy;
  const showTaxonomyReadout = Boolean(taxonomeEnabled && selectedTaxonomy && activeExecution?.experimentExecutionId === activeExecutionId);
  const taxonomyReadoutQuery = useQuery({
    queryKey: ["experiment-taxonomy-readout", id, experimentQuery.data?.projectId, activeExecutionId, selectedTaxonomy?.taxonomyRevisionId],
    queryFn: async ({ signal }) => {
      const readout = await api.getTaxonomyReadout(id!, signal, activeExecutionId);
      if (readout.experimentExecutionId !== activeExecutionId ||
          readout.taxonomyRevisionId !== selectedTaxonomy?.taxonomyRevisionId) {
        throw new Error("The current Taxonome execution has changed. Refresh the experiment.");
      }
      return readout;
    },
    enabled: showTaxonomyReadout && activeTab === "reports",
    refetchInterval: query => query.state.status === "success" && query.state.data?.status === "processing" ? 5_000 : false,
    retry: false,
  });
  const selectedReadout = taxonomyReadoutQuery.isSuccess ? taxonomyReadoutQuery.data : undefined;
  const readoutError = taxonomyReadoutQuery.error instanceof ApiError && taxonomyReadoutQuery.error.status === 404
    ? null : taxonomyReadoutQuery.error;

  useEffect(() => {
    const next = new URLSearchParams(searchParams);

    // Rewrite old bookmarks without another history entry. When both forms are
    // present, the canonical value wins, even if it is later found to be stale.
    if (next.has("execution")) {
      next.delete("execution");
      if (selectedExecutionId) next.set("executionId", selectedExecutionId);
    }
    if (next.has("report")) {
      next.delete("report");
      if (selectedReportId) next.set("reportId", selectedReportId);
    }
    for (const key of ["executionId", "reportId", "reportType", "tab"]) {
      if (next.get(key) === "") next.delete(key);
    }

    if (
      selectedExecutionId &&
      selectedExecutionQuery.error instanceof ApiError &&
      selectedExecutionQuery.error.status === 404
    ) {
      // Report selections cannot survive the loss of their owning execution.
      next.delete("executionId");
      next.delete("reportType");
      next.delete("reportId");
    } else if (reportsQuery.isSuccess) {
      if (selectedReportType && selectedReportType !== reportSelection?.group.key) {
        next.delete("reportType");
      }
      if (selectedReportId && selectedReportId !== reportSelection?.report._id) {
        next.delete("reportId");
      }
      if (requestedTab && !EXPERIMENT_DETAIL_TABS.includes(requestedTab as ExperimentDetailTab)) {
        next.delete("tab");
      }
    }

    if (next.toString() !== searchParams.toString()) setSearchParams(next, { replace: true });
  }, [
    reportSelection,
    reportsQuery.isSuccess,
    searchParams,
    selectedExecutionId,
    selectedReportId,
    selectedReportType,
    selectedExecutionQuery.error,
    requestedTab,
    setSearchParams,
  ]);

  const sortedRequests = useMemo(() => {
    if (!activeExecution) return [];
    if (!sortColumn) return activeExecution.requests;
    const direction = sortDirection === "asc" ? 1 : -1;
    return [...activeExecution.requests].sort((left, right) => {
      const compared = requestSortValue(left, sortColumn).localeCompare(
        requestSortValue(right, sortColumn),
        undefined,
        { numeric: true, sensitivity: "base" },
      );
      if (compared !== 0) return compared * direction;
      return left.requestId.localeCompare(right.requestId) * direction;
    });
  }, [activeExecution, sortColumn, sortDirection]);

  useEffect(() => {
    setPage(1);
  }, [activeExecutionId, pageSize, routingEngines, routingTiers]);

  useEffect(() => {
    setSelectedRequestIds(new Set());
    setRemoveDialogOpen(false);
    setPreviewMember(null);
  }, [activeExecutionId]);


  const columns = useMemo<DataTableColumn<ExperimentRequestSummaryView>[]>(() => {
    const item = (request: ExperimentRequestSummaryView) =>
      experimentRunTableItem(request);
    const returnState = runNavigationState(
      `${location.pathname}${location.search}`,
      "Back to experiment",
    );
    const naturalColumns: DataTableColumn<ExperimentRequestSummaryView>[] = [
      {
        id: "requestId",
        header: "ID",
        sortable: true,
        width: "120px",
        sticky: "left",
        cell: (request) => <RunIdCell item={item(request)} />,
      },
      {
        id: "status",
        header: "Status",
        sortable: true,
        width: "110px",
        hidden: columnVisibility.isHidden("status"),
        cell: (request) => <RunStatusCell item={item(request)} />,
      },
      {
        id: "outcome",
        header: "Outcome",
        sortable: true,
        width: "110px",
        hidden: columnVisibility.isHidden("outcome"),
        cell: (request) => <RunOutcomeCell item={item(request)} />,
      },
      {
        id: "taxonomy",
        header: "Taxonomy",
        width: "150px",
        hidden: !taxonomeEnabled || columnVisibility.isHidden("taxonomy"),
        cell: (request) => <RunTaxonomyCell item={item(request)} />,
      },
      {
        id: "task",
        header: "Task",
        sortable: true,
        hidden: columnVisibility.isHidden("task"),
        cell: (request) => <RunTaskCell item={item(request)} />,
      },
      {
        id: "criteria",
        header: "Criteria",
        width: "180px",
        hidden: columnVisibility.isHidden("criteria"),
        cell: (request) => <RunCriteriaCell item={item(request)} />,
      },
      {
        id: "worker",
        header: "Worker",
        sortable: true,
        width: "180px",
        hidden: columnVisibility.isHidden("worker"),
        cell: (request) => <RunWorkerCell item={item(request)} />,
      },
      {
        id: "model",
        header: "Model",
        sortable: true,
        width: "180px",
        hidden: columnVisibility.isHidden("model"),
        cell: (request) => <RunModelCell item={item(request)} />,
      },
      {
        id: "effort",
        header: "Effort",
        width: "100px",
        hidden: columnVisibility.isHidden("effort"),
        cell: (request) => <RunEffortCell item={item(request)} />,
      },
      {
        id: "version",
        header: "Version",
        width: "110px",
        hidden: columnVisibility.isHidden("version"),
        cell: (request) => <RunVersionCell item={item(request)} />,
      },
      {
        id: "os",
        header: "OS",
        width: "120px",
        hidden: columnVisibility.isHidden("os"),
        cell: (request) => <RunOsCell item={item(request)} />,
      },
      {
        id: "mcp",
        header: "MCP",
        width: "180px",
        hidden: columnVisibility.isHidden("mcp"),
        cell: (request) => <RunMcpCell item={item(request)} />,
      },
      {
        id: "skills",
        header: "Skills",
        width: "180px",
        hidden: columnVisibility.isHidden("skills"),
        cell: (request) => <RunSkillsCell item={item(request)} />,
      },
      {
        id: "extensions",
        header: "Extensions",
        width: "190px",
        hidden: columnVisibility.isHidden("extensions"),
        cell: (request) => <RunExtensionsCell item={item(request)} />,
      },
      {
        id: "profile",
        header: "Profile",
        sortable: true,
        width: "150px",
        hidden: columnVisibility.isHidden("profile"),
        cell: (request) => <RunProfileCell item={item(request)} />,
      },
      {
        id: "priority",
        header: "Priority",
        sortable: true,
        width: "80px",
        hidden: columnVisibility.isHidden("priority"),
        cell: (request) => <RunPriorityCell item={item(request)} />,
      },
      {
        id: "attempt",
        header: "Attempt",
        width: "80px",
        hidden: columnVisibility.isHidden("attempt"),
        cell: (request) => <RunAttemptCell item={item(request)} />,
      },
      {
        id: "runId",
        header: "Run ID",
        sortable: true,
        width: "120px",
        hidden: columnVisibility.isHidden("runId"),
        cell: (request) => <ShortId id={request.runId} label="run ID" />,
      },
    ];
    const byId = new Map(naturalColumns.map((column) => [column.id, column]));
    const ordered = columnOrder.order
      .map((columnId) => byId.get(columnId))
      .filter(
        (
          column,
        ): column is DataTableColumn<ExperimentRequestSummaryView> =>
          Boolean(column),
      );
    return [
      ...ordered,
      {
        id: "actions",
        header: "",
        width: "80px",
        sticky: "right",
        cell: (request) => {
          const unavailable = isUnavailableExperimentMember(request);
          return (
            <div className="flex items-center justify-end gap-0.5">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                title="View run"
                disabled={unavailable}
                onClick={(event) => {
                  event.stopPropagation();
                  navigate(
                    runDetailUrl(request.requestId, request.runId),
                    { state: returnState },
                  );
                }}
              >
                <Eye className="h-3.5 w-3.5" />
                <span className="sr-only">View</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                title="Download archive"
                disabled={unavailable}
                onClick={(event) => {
                  event.stopPropagation();
                  window.open(
                    api.runArchiveUrl(request.requestId, request.runId),
                    "_blank",
                  );
                }}
              >
                <Download className="h-3.5 w-3.5" />
                <span className="sr-only">Download</span>
              </Button>
            </div>
          );
        },
      },
    ];
  }, [
    columnOrder.order,
    columnVisibility,
    location.pathname,
    location.search,
    navigate,
    runDetailUrl,
    taxonomeEnabled,
  ]);

  const selectExecution = (executionId: string) => {
    const next = new URLSearchParams(searchParams);
    next.delete("execution");
    if (executionId === currentExecutionId) {
      next.delete("executionId");
    } else {
      next.set("executionId", executionId);
    }
    next.delete("reportType");
    next.delete("reportId");
    next.delete("report");
    setSearchParams(next, { replace: true });
  };

  const selectReportType = (typeKey: string) => {
    const group = reportGroups.find((candidate) => candidate.key === typeKey);
    if (!group) return;
    const next = new URLSearchParams(searchParams);
    next.set("reportType", group.key);
    next.set("reportId", group.reports[0]._id);
    next.delete("report");
    setSearchParams(next, { replace: true });
  };

  const selectReportVersion = (reportId: string) => {
    if (!reportSelection) return;
    const next = new URLSearchParams(searchParams);
    next.set("reportType", reportSelection.group.key);
    next.set("reportId", reportId);
    next.delete("report");
    setSearchParams(next, { replace: true });
  };

  const selectTab = (value: string) => {
    if (!EXPERIMENT_DETAIL_TABS.includes(value as ExperimentDetailTab)) return;
    const next = new URLSearchParams(searchParams);
    next.set("tab", value);
    setSearchParams(next, { replace: true });
  };

  const changeSort = (column: string) => {
    if (!RUN_COLUMN_IDS.includes(column)) return;
    const nextColumn = column as RunSortColumn;
    if (nextColumn === sortColumn) {
      setSortDirection((current) => (current === "asc" ? "desc" : "asc"));
      return;
    }
    setSortColumn(nextColumn);
    setSortDirection("asc");
  };

  if (experimentQuery.isLoading) {
    return (
      <div className="p-6 text-sm text-muted-foreground">
        Loading experiment…
      </div>
    );
  }
  if (experimentQuery.isError || !experimentQuery.data) {
    const correlationOnly =
      experimentQuery.error instanceof ApiError &&
      experimentQuery.error.status === 404;
    return (
      <div className="mx-auto w-full max-w-4xl space-y-4 p-6">
        <Button variant="ghost" size="sm" asChild className="-ml-3">
          <Link to="/experiments">
            <ArrowLeft className="mr-2 h-4 w-4" />
            Experiments
          </Link>
        </Button>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              {correlationOnly
                ? "Historical experiment correlation"
                : "Experiment could not be loaded"}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm text-muted-foreground">
            {correlationOnly ? (
              <>
                <p>
                  <span className="font-mono text-foreground">{id}</span> is
                  attached to historical runs but has no canonical Experiment
                  document.
                </p>
                <p>
                  This correlation is view-only. It cannot be retried or used to
                  trigger processing.
                </p>
              </>
            ) : (
              <p className="text-destructive">
                {experimentQuery.error instanceof Error
                  ? experimentQuery.error.message
                  : "The experiment request failed."}
              </p>
            )}
          </CardContent>
        </Card>
      </div>
    );
  }

  const experiment = experimentQuery.data;
  const lifecycleActive =
    experiment.lifecycle?.phase === "deleting" ||
    experiment.lifecycle?.phase === "deleted" ||
    experiment.lifecycle?.phase === "restoring";
  const canRetry =
    !lifecycleActive &&
    !["waiting", "processing"].includes(experiment.readiness ?? "");
  const canUndoDelete = experiment.lifecycle?.phase === "deleting" && experiment.lifecycle.blocking.length > 0;
  const selectedValue =
    activeExecution?.experimentExecutionId ??
    selectedExecutionId ??
    experiment.execution.experimentExecutionId;

  return (
    <div className="mx-auto w-full max-w-6xl space-y-4 p-6">
      <header
        className="flex flex-wrap items-start justify-between gap-4"
        data-slot="experiment-detail-header"
      >
        <div>
          <Button variant="ghost" size="sm" asChild className="-ml-3 mb-1">
            <Link to="/experiments">
              <ArrowLeft className="mr-2 h-4 w-4" />
              Experiments
            </Link>
          </Button>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold">
              {experiment.metadata.name}
            </h1>
            <ShortId id={experiment.experimentId} label="experiment ID" />
            <Badge
              variant={
                ["failed", "blocked", "deleted"].includes(experimentDisplayStatus(experiment))
                  ? "destructive"
                  : "secondary"
              }
            >
              {experimentDisplayStatus(experiment)}
            </Badge>
            {isViewingHistorical && (
              <Badge variant="outline">Historical attempt</Badge>
            )}
          </div>
          {experiment.metadata.description && (
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
              {experiment.metadata.description}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-end gap-2">
          {experiment.lifecycle?.phase === "deleted" || canUndoDelete ? (
            <Button
              onClick={() => restoreExperiment.mutate()}
              disabled={restoreExperiment.isPending}
            >
              <ArchiveRestore className="mr-2 h-4 w-4" />
              {restoreExperiment.isPending ? "Restoring…" : canUndoDelete ? "Undo deletion" : "Restore"}
            </Button>
          ) : !experiment.lifecycle ? (
            <Button
              variant="destructive"
              onClick={() => setDeleteDialogOpen(true)}
            >
              <Trash2 className="mr-2 h-4 w-4" />
              Delete
            </Button>
          ) : null}
          <div className="space-y-1">
            <label
              htmlFor="experiment-attempt"
              className="block text-xs font-medium text-muted-foreground"
            >
              Processing attempt
            </label>
            <Select value={selectedValue} onValueChange={selectExecution}>
              <SelectTrigger
                id="experiment-attempt"
                aria-label="Experiment attempt"
                className="w-[230px]"
              >
                <Clock className="mr-2 h-4 w-4" />
                <SelectValue placeholder="Select attempt" />
              </SelectTrigger>
              <SelectContent align="end">
                {attemptOptions.map((execution) => {
                  const current =
                    execution.experimentExecutionId === currentExecutionId;
                  return (
                    <SelectItem
                      key={execution.experimentExecutionId}
                      value={execution.experimentExecutionId}
                    >
                      Attempt {execution.attemptNumber}
                      {current ? " · current" : " · historical"}
                      {repeatedAttempts.has(execution.attemptNumber)
                        ? ` · ${execution.experimentExecutionId.slice(0, 8)}` : ""}
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
            {executionsQuery.hasNextPage && <Button size="sm" variant="link" disabled={executionsQuery.isFetchingNextPage}
              onClick={() => void executionsQuery.fetchNextPage()}>Load older executions</Button>}
          </div>
        </div>
      </header>

      {experiment.lifecycle && (
        <Card
          className={
            experiment.lifecycle.blocking.length > 0
              ? "border-destructive/40"
              : undefined
          }
        >
          <CardHeader>
            <CardTitle className="text-base">
              Lifecycle operation · {experiment.lifecycle.phase}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p className="text-muted-foreground">
              Requests {experiment.lifecycle.progress.completedRequests}/
              {experiment.lifecycle.progress.expectedRequests} · Reports{" "}
              {experiment.lifecycle.progress.completedReports}/
              {experiment.lifecycle.progress.expectedReports}
            </p>
            <p className="font-mono text-xs text-muted-foreground">
              {experiment.lifecycle.operationId}
            </p>
            {experiment.lifecycle.blocking.length > 0 && (
              <div className="space-y-1 text-destructive">
                {experiment.lifecycle.blocking.map((blocker) => (
                  <p key={`${blocker.kind}:${blocker.id}:${blocker.reason}`}>
                    {blocker.kind} {blocker.id}: {blocker.reason}
                    {blocker.error ? ` · ${blocker.error}` : ""}
                  </p>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {selectedExecutionQuery.isLoading && (
        <p className="text-sm text-muted-foreground">
          Loading processing attempt…
        </p>
      )}
      {selectedExecutionQuery.isError && (
        <Card className="border-destructive/40">
          <CardContent className="py-4 text-sm text-destructive">
            {selectedExecutionQuery.error instanceof Error
              ? selectedExecutionQuery.error.message
              : "The selected processing attempt could not be loaded."}
          </CardContent>
        </Card>
      )}

      {activeExperiment && activeExecution && (
        <Tabs value={activeTab} onValueChange={selectTab}>
          <TabsList aria-label="Experiment detail sections">
            <TabsTrigger value="runs">Runs</TabsTrigger>
            <TabsTrigger value="reports">Reports</TabsTrigger>
            <TabsTrigger value="processing">Processing</TabsTrigger>
          </TabsList>

          <TabsContent value="runs" className="mt-4">
            <Card>
              <CardContent className="p-6">
                <EmbeddedTableBlock
                  title={`Runs in attempt ${activeExecution.attemptNumber}`}
                  description={
                    isViewingHistorical
                      ? "Open a row to inspect the exact request/run pair captured by this historical processing attempt."
                      : `Revision ${experiment.revision.revisionNumber} · ${experiment.revision.memberCount} current members. Select runs to remove them in one new revision.`
                  }
                  actions={
                    <div className="flex flex-wrap items-center gap-2">
                      {!isViewingHistorical && !lifecycleActive && <ExperimentRunActions experiment={experiment}
                        taxonomeEnabled={taxonomeEnabled} onSuccess={updated => {
                          queryClient.setQueryData(["experiment", id], updated);
                          void queryClient.invalidateQueries({ queryKey: ["experiment-executions", id] });
                          void queryClient.invalidateQueries({ queryKey: ["experiment-attach-candidates"] });
                          void queryClient.invalidateQueries({ queryKey: ["experiments"] });
                          void queryClient.invalidateQueries({ queryKey: ["runs"] });
                          setSelectedRequestIds(new Set()); setPage(1); setSearchParams({ tab: "runs" });
                        }} />}
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="outline" size="sm">
                            Routing engine
                            {routingEngines.length > 0
                              ? ` (${routingEngines.length})`
                              : ""}
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuLabel>Requested engine</DropdownMenuLabel>
                          <DropdownMenuCheckboxItem
                            checked={routingEngines.includes("fusion")}
                            onCheckedChange={() =>
                              setRoutingEngines((current) =>
                                current.includes("fusion") ? [] : ["fusion"]
                              )
                            }
                          >
                            Fusion
                          </DropdownMenuCheckboxItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="outline" size="sm">
                            Routing tier
                            {routingTiers.length > 0
                              ? ` (${routingTiers.length})`
                              : ""}
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuLabel>Requested tier</DropdownMenuLabel>
                          {(["standard", "high", "max"] as const).map((tier) => (
                            <DropdownMenuCheckboxItem
                              key={tier}
                              checked={routingTiers.includes(tier)}
                              onCheckedChange={() =>
                                setRoutingTiers((current) =>
                                  current.includes(tier)
                                    ? current.filter((value) => value !== tier)
                                    : [...current, tier]
                                )
                              }
                            >
                              {tier.charAt(0).toUpperCase() + tier.slice(1)}
                            </DropdownMenuCheckboxItem>
                          ))}
                        </DropdownMenuContent>
                      </DropdownMenu>
                      {!isViewingHistorical && (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={
                            selectedRequestIds.size === 0 ||
                            removeMembers.isPending ||
                            lifecycleActive
                          }
                          onClick={() => setRemoveDialogOpen(true)}
                        >
                          <Unlink className="mr-2 h-4 w-4" />
                          Remove
                          {selectedRequestIds.size > 0
                            ? ` (${selectedRequestIds.size})`
                            : ""}
                        </Button>
                      )}
                      <CustomizeColumnsLink
                        onClick={() => setCustomizingColumns((open) => !open)}
                      />
                    </div>
                  }
                >
                  <div className="flex min-h-0 items-start gap-3">
                    {customizingColumns && (
                      <CustomizeColumnsPanel
                        columns={RUN_COLUMN_OPTIONS.filter(column => taxonomeEnabled || column.id !== "taxonomy")}
                        hidden={columnVisibility.hidden}
                        onToggle={columnVisibility.toggle}
                        onSetHidden={columnVisibility.setHidden}
                        onReset={() => {
                          columnVisibility.reset();
                          columnOrder.reset();
                        }}
                        onClose={() => setCustomizingColumns(false)}
                        order={columnOrder.order}
                        onReorder={columnOrder.setOrder}
                      />
                    )}
                    <div
                      className={
                        previewMember
                          ? "grid min-w-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1fr)_360px]"
                          : "min-w-0 flex-1"
                      }
                    >
                      <RunsTable
                        items={sortedRequests}
                        columns={columns}
                        getRowId={(request) => request.requestId}
                        activeId={previewMember?.requestId}
                        onRowClick={(request) => {
                          if (isUnavailableExperimentMember(request)) {
                            return;
                          }
                          setPreviewMember(request);
                        }}
                        sort={sortColumn}
                        sortDir={sortDirection}
                        onSortChange={changeSort}
                        density="compact"
                        selection={
                          isViewingHistorical
                            ? undefined
                            : {
                                selectedIds: selectedRequestIds,
                                onToggle: (requestId) =>
                                  setSelectedRequestIds((current) => {
                                    const id = String(requestId);
                                    const request = activeExecution.requests.find(
                                      (candidate) =>
                                        candidate.requestId === id,
                                    );
                                    if (
                                      !request ||
                                      isUnavailableExperimentMember(request)
                                    ) {
                                      return current;
                                    }
                                    const next = new Set(current);
                                    if (next.has(id)) next.delete(id);
                                    else next.add(id);
                                    return next;
                                  }),
                                onToggleAll: (requestIds) =>
                                  setSelectedRequestIds((current) => {
                                    const next = new Set(current);
                                    const eligible = new Set(
                                      activeExecution.requests
                                        .filter(
                                          (request) =>
                                            !isUnavailableExperimentMember(
                                              request,
                                            ),
                                        )
                                        .map((request) => request.requestId),
                                    );
                                    const ids = requestIds
                                      .map(String)
                                      .filter((id) => eligible.has(id));
                                    const allSelected = ids.every((requestId) =>
                                      next.has(requestId)
                                    );
                                    for (const requestId of ids) {
                                      if (allSelected) next.delete(requestId);
                                      else next.add(requestId);
                                    }
                                    return next;
                                  }),
                              }
                        }
                        emptyState={
                          <div className="py-6 text-sm text-muted-foreground">
                            {(activeExecution.matchingRequestCount ??
                              activeExecution.requestCount) === 0
                              ? "This processing attempt has no runs."
                              : `${activeExecution.matchingRequestCount ?? activeExecution.requestCount} matching linked runs are stored outside the resolved response.`}
                          </div>
                        }
                        pagination={
                          (activeExecution.matchingRequestCount ??
                            activeExecution.requestCount) > 0
                            ? {
                                page,
                                pageSize,
                                total:
                                  activeExecution.matchingRequestCount ??
                                  activeExecution.requestCount,
                                pageSizeOptions: [10, 25, 50],
                                onPageChange: setPage,
                                onPageSizeChange: setPageSize,
                              }
                            : undefined
                        }
                      />
                      {previewMember && (
                        <div className="min-h-[520px] overflow-hidden rounded-md border">
                          <RunPreviewPanel
                            requestId={previewMember.requestId}
                            runId={previewMember.runId}
                            fullViewUrl={runDetailUrl(previewMember.requestId, previewMember.runId)}
                            onClose={() => setPreviewMember(null)}
                            navigationState={runNavigationState(
                              `${location.pathname}${location.search}`,
                              "Back to experiment",
                            )}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                </EmbeddedTableBlock>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="reports" className="mt-4 space-y-4">
            {showTaxonomyReadout && (
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center justify-between gap-4">
                    <span>Taxonome readout</span>
                    {!isViewingHistorical && <Button
                      size="sm"
                      variant="outline"
                      disabled={!activeExecution.requestCount || retryTaxonomyReadout.isPending || taxonomyReadoutQuery.isLoading || Boolean(readoutError) || selectedReadout?.status === "processing"}
                      onClick={() => retryTaxonomyReadout.mutate()}
                    >
                      <RotateCcw className="mr-2 h-4 w-4" />
                      Retry
                    </Button>}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-3 text-sm">
                  {readoutError ? <p role="alert">{readoutError.message}</p> : selectedReadout ? (
                    <>
                      <Badge variant={selectedReadout.status === "done" ? "default" : "secondary"}>
                        {selectedReadout.status}
                      </Badge>
                      {selectedReadout.error && (
                        <p className="text-destructive">{selectedReadout.error}</p>
                      )}
                      {selectedReadout.status === "done" && (
                        <div className="flex gap-2">
                          <Button asChild size="sm" variant="outline">
                            <a href={`/api/v1/experiments/${encodeURIComponent(id!)}/taxonomy-readout/json?${new URLSearchParams({ projectId: experiment.projectId, executionId: activeExecution.experimentExecutionId })}`}>
                              {selectedReadout.partCount ? `JSON index (${selectedReadout.partCount} parts)` : "JSON"}
                            </a>
                          </Button>
                          <Button asChild size="sm" variant="outline">
                            <a href={`/api/v1/experiments/${encodeURIComponent(id!)}/taxonomy-readout/markdown?${new URLSearchParams({ projectId: experiment.projectId, executionId: activeExecution.experimentExecutionId })}`}>
                              Markdown
                            </a>
                          </Button>
                          {selectedReadout.interactive?.status === "done" && <Button asChild size="sm" variant="outline">
                            <a download href={`/api/v1/experiments/${encodeURIComponent(id!)}/taxonomy-readout/interactive/html?${new URLSearchParams({
                              projectId: experiment.projectId, executionId: activeExecution.experimentExecutionId,
                              taxonomyRevisionId: selectedReadout.taxonomyRevisionId, generation: selectedReadout.interactive.generation,
                            })}`}>Download HTML</a>
                          </Button>}
                        </div>
                      )}
                      {selectedReadout.status === "done" && selectedReadout.partCount && (
                        <p className="text-muted-foreground">
                          To save the complete JSON file, use{" "}
                          <code>scope experiment taxonomy-readout &lt;id&gt; --format json -o readout.json</code>.
                        </p>
                      )}
                      {selectedReadout.status === "done" && selectedReadout.interactive?.status === "done" && (
                        <TaxonomyInteractiveReport
                          key={`${experiment.projectId}:${activeExecution.experimentExecutionId}:${selectedReadout.interactive.generation}`}
                          projectId={experiment.projectId}
                          experimentId={experiment.experimentId}
                          executionId={activeExecution.experimentExecutionId}
                          taxonomyRevisionId={selectedReadout.taxonomyRevisionId}
                          reference={selectedReadout.interactive}
                        />
                      )}
                      {selectedReadout.interactive?.status === "waiting" && (
                        <p>Select a member baseline to generate the interactive comparison. Summary downloads are available.</p>
                      )}
                      {selectedReadout.interactive?.status === "unavailable" && (
                        <p className="text-muted-foreground">
                          Interactive view unavailable: {selectedReadout.interactive.memberCount.toLocaleString()} members exceeds the
                          {" "}{selectedReadout.interactive.limit.toLocaleString()}-member safety limit. Use the JSON or Markdown downloads above.
                        </p>
                      )}
                      {selectedReadout.interactive?.status === "failed" && (
                        <p role="alert">Interactive view failed: {selectedReadout.interactive.error} Summary downloads remain available.</p>
                      )}
                    </>
                  ) : (
                    <p className="text-muted-foreground">
                      {isViewingHistorical ? "No typed report was published for this historical execution." :
                        "The report is generated automatically when every exact member's pinned evaluation is ready. Retry is available for recovery."}
                    </p>
                  )}
                </CardContent>
              </Card>
            )}
            <ExperimentReportCard
              experimentId={experiment.experimentId}
              experimentExecutionId={activeExecution.experimentExecutionId}
              attemptNumber={activeExecution.attemptNumber}
              groups={reportGroups}
              selection={reportSelection}
              structuredUrl={
                reportSelection?.report.structuredArtifact
                  ? api.experimentReportStructuredUrl(
                      experiment.experimentId,
                      activeExecution.experimentExecutionId,
                      reportSelection.report._id,
                    )
                  : undefined
              }
              isLoading={reportsQuery.isLoading}
              error={
                reportsQuery.isError
                  ? reportsQuery.error instanceof Error
                    ? reportsQuery.error.message
                    : "Report could not be loaded."
                  : undefined
              }
              isProcessing={
                ["queued", "processing"].includes(
                  handlerStatus(
                    activeExecution.handlerProgress["pp-readout"],
                  ) ?? "",
                ) &&
                activeExecution.readiness !== "failed" &&
                activeExecution.readiness !== "blocked"
              }
              isBlocked={activeExecution.readiness === "blocked"}
              onReportTypeChange={selectReportType}
              onReportVersionChange={selectReportVersion}
              onRetry={() => {
                const templateId = reportSelection?.report.templateId;
                if (templateId && !isViewingHistorical) {
                  retryReport.mutate(templateId);
                  return;
                }
                void reportsQuery.refetch();
              }}
            />
          </TabsContent>

          <TabsContent value="processing" className="mt-4 space-y-4">
            <div className="flex justify-end">
              <Button
                variant="outline"
                onClick={() => retry.mutate()}
                disabled={retry.isPending || !canRetry || isViewingHistorical}
                title={
                  isViewingHistorical
                    ? "Return to the current attempt to retry processing"
                    : undefined
                }
              >
                <RotateCcw className="mr-2 h-4 w-4" />
                Retry processing
              </Button>
            </div>
            <ExperimentStatusCard experiment={activeExperiment} />
            {!isViewingHistorical && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Report templates</CardTitle>
                </CardHeader>
                <CardContent className="space-y-5">
                  <p className="text-sm text-muted-foreground">
                    Changing selectable reports publishes a new immutable Experiment
                    revision. Automatic reports run after the built-in readout.
                  </p>
                  <div>
                    <div className="mb-2 text-sm font-medium">
                      Selectable manual reports
                    </div>
                    <div className="space-y-2">
                      {manualTemplates.map((template) => (
                        <label
                          key={template.id}
                          className="flex items-center gap-2 text-sm"
                        >
                          <input
                            type="checkbox"
                            checked={selectedTemplateIds.has(template.id)}
                            disabled={!template.enabled}
                            onChange={() =>
                              setSelectedTemplateIds((current) => {
                                const next = new Set(current);
                                if (next.has(template.id)) next.delete(template.id);
                                else next.add(template.id);
                                return next;
                              })
                            }
                          />
                          <span>{template.name}</span>
                          <Badge variant="secondary">v{template.currentVersion}</Badge>
                          {!template.enabled && (
                            <Badge variant="outline">Unavailable</Badge>
                          )}
                        </label>
                      ))}
                      {manualTemplates.length === 0 && (
                        <p className="text-sm text-muted-foreground">
                          No selectable Experiment report templates.
                        </p>
                      )}
                    </div>
                    <Button
                      className="mt-3"
                      size="sm"
                      onClick={() => updateTemplates.mutate()}
                      disabled={updateTemplates.isPending}
                    >
                      {updateTemplates.isPending
                        ? "Publishing revision…"
                        : "Publish report configuration"}
                    </Button>
                  </div>
                  <TemplateCategory
                    title="Automatic always"
                    templates={alwaysTemplates}
                    summaries={activeExecution.reportTemplates ?? {}}
                  />
                  <TemplateCategory
                    title="Automatic linked-run"
                    templates={linkedTemplates}
                    summaries={activeExecution.reportTemplates ?? {}}
                  />
                </CardContent>
              </Card>
            )}
            <ExecutionSummary
              execution={activeExecution}
              current={!isViewingHistorical}
            />
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Handler progress</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2">
                {Object.entries(activeExecution.handlerProgress).length ===
                0 ? (
                  <p className="text-sm text-muted-foreground">
                    No handlers are registered for this attempt.
                  </p>
                ) : (
                  Object.entries(activeExecution.handlerProgress).map(
                    ([handlerId, progress]) => (
                      <div
                        key={handlerId}
                        className="flex flex-wrap items-center gap-2 text-sm"
                      >
                        <span className="font-mono text-xs">{handlerId}</span>
                        <Badge variant="outline">
                          {handlerStatus(progress) ?? "unknown"}
                        </Badge>
                        {handlerError(progress) && (
                          <span className="text-destructive">
                            {handlerError(progress)}
                          </span>
                        )}
                      </div>
                    ),
                  )
                )}
              </CardContent>
            </Card>
            {activeExperiment.blocking.length > 0 && (
              <Card className="border-destructive/40">
                <CardHeader>
                  <CardTitle className="text-base">
                    Blocking dependencies
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-2">
                  {activeExperiment.blocking.map((blocking, index) => (
                    <div
                      key={`${blocking.handlerId}:${blocking.requestId ?? index}`}
                      className="flex flex-wrap items-center gap-2 text-sm"
                    >
                      {blocking.requestId && (
                        <Link
                          to={runDetailUrl(blocking.requestId, blocking.runId)}
                          className="font-mono text-primary hover:underline"
                        >
                          {blocking.requestId.slice(0, 8)}
                        </Link>
                      )}
                      <Badge variant="destructive">{blocking.reason}</Badge>
                      <span className="font-mono text-xs text-muted-foreground">
                        {blocking.handlerId}
                      </span>
                      {blocking.error && <span>{blocking.error}</span>}
                    </div>
                  ))}
                </CardContent>
              </Card>
            )}
          </TabsContent>
        </Tabs>
      )}

      <AlertDialog open={removeDialogOpen} onOpenChange={setRemoveDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove {selectedRequestIds.size} run
              {selectedRequestIds.size === 1 ? "" : "s"} from this Experiment?
            </AlertDialogTitle>
            <AlertDialogDescription>
              One membership request will publish a new immutable revision based
              on revision {experiment.revision.revisionNumber}. The runs
              themselves will not be deleted.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                event.preventDefault();
                removeMembers.mutate();
              }}
              disabled={
                removeMembers.isPending ||
                selectedRequestIds.size === 0 ||
                isViewingHistorical
              }
            >
              {removeMembers.isPending ? "Removing…" : "Remove runs"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this Experiment?</AlertDialogTitle>
            <AlertDialogDescription>
              This starts an asynchronous recoverable cascade. The Experiment
              becomes non-dispatchable immediately, and its current member
              requests and generated reports are soft-deleted. Report artifacts
              are retained and independently deleted records are not changed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteExperiment.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                event.preventDefault();
                deleteExperiment.mutate();
              }}
              disabled={deleteExperiment.isPending}
            >
              {deleteExperiment.isPending
                ? "Starting deletion…"
                : "Delete Experiment"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
