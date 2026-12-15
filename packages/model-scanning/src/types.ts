// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Model scanning shared types.
 *
 * These are used by both the model-scanning package (reconciliation, utilities)
 * and the per-provider scanner apps.
 */

/**
 * Structured capability data discovered from a provider API.
 */
export interface ModelCapabilities {
  /** Supported reasoning effort levels (e.g. ["low", "medium", "high"]). */
  reasoningEffort?: string[];
  /** Whether the model supports tool/function calls. */
  toolCalls?: boolean;
  /** Whether the model supports vision/image inputs. */
  vision?: boolean;
  /** Whether the model supports streaming responses. */
  streaming?: boolean;
  /** Whether the model supports adaptive thinking (extended thinking). */
  adaptiveThinking?: boolean;
  /** Maximum thinking budget in tokens, if applicable. */
  maxThinkingBudget?: number;
}

/**
 * A model discovered by a provider scanner (before persistence).
 */
export interface ScannedModel {
  /** Model identifier as returned by the provider API (e.g. "gpt-4.1"). */
  id: string;
  /** Provider-reported date when the model became available, if known. */
  providerAvailableFrom?: Date;
  /** Provider-reported planned end-of-life / deprecation date, if known. */
  providerEndOfLife?: Date;
  /** Any additional provider-specific metadata worth keeping. */
  metadata?: Record<string, unknown>;
  /** Structured capability data from the provider API. */
  capabilities?: ModelCapabilities;
}

/**
 * Result of a single provider scan.
 */
export interface ScanResult {
  /** Provider identifier (e.g. "github-copilot", "anthropic"). */
  provider: string;
  /** Models discovered in this scan. */
  models: ScannedModel[];
  /** Timestamp when the scan was performed. */
  scannedAt: Date;
  /** Latest worker-identity Fusion routing discovery, if this provider supports it. */
  modelRoutingCatalog?: {
    engine: "fusion";
    status: "available" | "unavailable";
    tiers: Array<{
      tier: "standard" | "high" | "max";
      enabled: boolean;
      pickerVisible: boolean;
      reason?: string;
      message?: string;
    }>;
    discoveredAt: Date;
    defaultTier?: "standard" | "high" | "max";
    error?: string;
  };
}

/**
 * MongoDB document for a scanned model.
 * Tracks lifecycle: when the model was first seen, last seen, and when it
 * disappeared from the provider's API.
 */
export interface ModelDocument {
  /** Model identifier (e.g. "gpt-4.1"). Compound key with agentId. */
  _id: string;
  /** Provider identifier (e.g. "github-copilot", "anthropic"). */
  provider: string;
  /** Which coding agent this model was discovered for. */
  agentId: string;
  /** First time our scanner discovered this model. */
  firstSeenAt: Date;
  /** Last scan where this model was still present. */
  lastSeenAt: Date;
  /** Set when a previously-seen model no longer appears in the provider's API. */
  disappearedAt?: Date;
  /** Provider-reported date when the model became available. */
  providerAvailableFrom?: Date;
  /** Provider-reported planned end-of-life / deprecation date. */
  providerEndOfLife?: Date;
  /** Any additional provider-specific metadata. */
  metadata?: Record<string, unknown>;
  /** Structured capability data from the provider API. */
  capabilities?: ModelCapabilities;
}

/**
 * Report returned by the reconciliation process.
 */
export interface ReconcileReport {
  /** Model IDs that appeared for the first time. */
  added: string[];
  /** Model IDs that were previously seen but are no longer in the scan. */
  removed: string[];
  /** Model IDs that were already known and still present. */
  unchanged: string[];
}

/**
 * Request body for POST /api/v1/models/sync.
 */
export interface ModelSyncRequest {
  agentId: string;
  provider: string;
  models: ScannedModel[];
  scannedAt: string; // ISO 8601
  modelRoutingCatalog?: {
    engine: "fusion";
    status: "available" | "unavailable";
    tiers: Array<{
      tier: "standard" | "high" | "max";
      enabled: boolean;
      pickerVisible: boolean;
      reason?: string;
      message?: string;
    }>;
    discoveredAt: string;
    defaultTier?: "standard" | "high" | "max";
    error?: string;
  };
}

/**
 * Agent definition used for upserting via the API.
 */
export interface AgentDefinition {
  _id: string;
  name: string;
  description?: string;
  modelProvider?: string;
  supportedModels: string[];
  defaultModel?: string;
}
