// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import { extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import { LogEventSchema } from "./request.js";

extendZodWithOpenApi(z);

export const InsightReferenceSchema = z
  .object({
    insightId: z.string(),
    referencedAt: z.coerce.date(),
    isNew: z.boolean(),
  })
  .openapi("InsightReference");

export const ReporterSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    gitHash: z.string(),
    model: z.string(),
    agentId: z.string(),
    agentVersion: z.string(),
  })
  .openapi("Reporter");

export const ReportStatusSchema = z.enum([
  "pending",
  "generating",
  "completed",
  "failed",
]);

export const StructuredReportArtifactSchema = z
  .object({
    schemaId: z.string(),
    schemaVersion: z.string(),
    contentType: z.literal("application/json"),
    url: z.string(),
    contentIntegrity: z.object({
      sizeBytes: z.number().int().positive().max(128 * 1024 * 1024),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
    }).strict().optional(),
    presentation: z.object({
      schema_version: z.literal("taxonome/report-presentation/v1"),
      primary_outcome: z.object({
        kind: z.enum(["taxonomy", "imported-criterion", "imported-gate"]),
        metric_key: z.string().min(1), label: z.string(),
      }).strict().optional(),
    }).strict().optional(),
  })
  .openapi("StructuredReportArtifact");

export const ReportResponseSchema = z
  .object({
    _id: z.string(),
    requestId: z.string().optional(),
    runId: z.string().optional(),
    experimentId: z.string().optional(),
    experimentExecutionId: z.string().optional(),
    templateId: z.string().optional(),
    templateVersionId: z.string().optional(),
    templateVersion: z.number().int().positive().optional(),
    templateContentFingerprint: z.string().optional(),
    reportVersion: z.number().int().positive().optional(),
    supersedesReportId: z.string().optional(),
    reporter: ReporterSchema.optional(),
    content: z.string().optional(),
    structuredArtifact: StructuredReportArtifactSchema.optional(),
    status: ReportStatusSchema,
    error: z.string().optional(),
    insightReferences: z.array(InsightReferenceSchema).optional(),
    createdAt: z.coerce.date(),
    updatedAt: z.coerce.date().optional(),
    deletedAt: z.coerce.date().optional(),
    deletionProvenance: z
      .object({
        kind: z.literal("experiment"),
        experimentId: z.string().min(1),
        operationId: z.string().min(1),
      })
      .strict()
      .optional(),
    projectId: z.string(),
  })
  .refine(
    (report) =>
      report.requestId !== undefined ||
      (report.experimentId !== undefined &&
        report.experimentExecutionId !== undefined),
    {
      message:
        "Report must identify either a request or an exact Experiment execution",
    },
  )
  .openapi("ReportResponse");

export const CreateReportInputSchema = z
  .object({
    requestId: z.string(),
    templateId: z.string().optional(),
  })
  .openapi("CreateReportInput");

export const BulkCreateReportsInputSchema = z
  .object({
    requestIds: z.array(z.string()),
    templateId: z.string().optional(),
  })
  .openapi("BulkCreateReportsInput");

export const BulkReportStatusInputSchema = z
  .object({
    requestIds: z.array(z.string()),
  })
  .openapi("BulkReportStatusInput");

export const TriggerReportsInputSchema = z
  .union([
    // The portal's explicit re-trigger creates new reports on each click.
    z.strictObject({ requestId: z.string().min(1) }),
    // Never strip a partial scheduler identity and fall back to manual creation.
    z.strictObject({
      requestId: z.string().min(1),
      runId: z.string().min(1),
      projectId: z.string().min(1),
    }),
  ])
  .openapi("TriggerReportsInput");

export const BulkTriggerReportsInputSchema = z
  .object({
    requestIds: z.array(z.string()),
  })
  .openapi("BulkTriggerReportsInput");

export const BulkReportSummaryInputSchema = z
  .object({
    requestIds: z.array(z.string()),
  })
  .openapi("BulkReportSummaryInput");

export const ReportSummarySchema = z
  .object({
    total: z.number(),
    pending: z.number(),
    generating: z.number(),
    completed: z.number(),
    failed: z.number(),
  })
  .openapi("ReportSummary");

export const BulkReportSummaryResponseSchema = z
  .record(z.string(), ReportSummarySchema)
  .openapi("BulkReportSummaryResponse");
