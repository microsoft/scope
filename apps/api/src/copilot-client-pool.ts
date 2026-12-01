// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import {
  CopilotClient,
  type CopilotSession,
  type PermissionHandler,
} from "@github/copilot-sdk";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Pool, TimeoutError as PoolTimeoutError } from "tarn";
import { TokenManagerClient, withRetry } from "shared";

const DEFAULT_POOL_SIZE = 2;
const DEFAULT_ACQUIRE_TIMEOUT_MS = 30_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

interface CopilotPoolResource {
  client: CopilotClient;
  rootDirectory: string;
  defaultModel: string;
  availableModels: Set<string>;
  healthy: boolean;
  retirement?: Promise<void>;
}

export interface CopilotPoolStats {
  used: number;
  free: number;
  pendingAcquires: number;
  pendingCreates: number;
  resources: number;
  resourcesCreated: number;
  sessionsCreated: number;
  sessionsDeleted: number;
}

export interface CopilotCompletionRequest {
  systemPrompt: string;
  userPrompt: string;
  model?: string;
}

export class CopilotCredentialUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CopilotCredentialUnavailableError";
  }
}

class UnsupportedCopilotModelError extends Error {}

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isInteger(parsed) && parsed > 0) return parsed;
  console.warn(`[portal-copilot] ignoring invalid ${name}=${JSON.stringify(raw)}`);
  return fallback;
}

function sanitizedRuntimeEnv(): Record<string, string | undefined> {
  const allowed = [
    "PATH",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
  ] as const;

  const env: Record<string, string | undefined> = {};
  for (const name of allowed) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  const causeText =
    cause && typeof cause === "object"
      ? `${"message" in cause ? String(cause.message) : ""} ${"code" in cause ? String(cause.code) : ""}`
      : "";
  return `${error.message} ${causeText}`.trim();
}

function isRetryableCopilotError(error: unknown): boolean {
  // Tarn may attach a transport-related message to an expired acquisition.
  if (
    error instanceof PoolTimeoutError ||
    error instanceof UnsupportedCopilotModelError ||
    error instanceof CopilotCredentialUnavailableError ||
    isCopilotCredentialFailure(error) ||
    isResponseDeadline(error)
  ) return false;
  const text = errorText(error).toLowerCase();
  if (text.includes("protocol version mismatch")) return false;
  return [
    "fetch failed",
    "econnreset",
    "econnrefused",
    "etimedout",
    "socket hang up",
    "rate limit",
    "too many requests",
    "http 429",
    "http 500",
    "http 502",
    "http 503",
    "http 504",
  ].some((pattern) => text.includes(pattern));
}

function isCopilotCredentialFailure(error: unknown): boolean {
  const text = errorText(error).toLowerCase();
  return [
    "authentication",
    "unauthorized",
    "forbidden",
    "invalid token",
    "not entitled",
    "copilot license",
    "no available models",
  ].some((pattern) => text.includes(pattern));
}

class CopilotResponseDeadlineError extends Error {}

function isResponseDeadline(error: unknown): boolean {
  return error instanceof CopilotResponseDeadlineError ||
    (error instanceof Error && /^Timeout after \d+ms waiting for session\.idle$/.test(error.message));
}

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  failure: string | Error,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(typeof failure === "string" ? new Error(failure) : failure), timeoutMs);
  });
  return Promise.race([operation, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

const denyPermissions: PermissionHandler = () => ({
  kind: "reject",
  feedback: "Portal AI completions do not permit tool execution.",
});

export class PortalCopilotClientPool {
  private readonly tokenClient: Pick<TokenManagerClient, "acquireToken">;
  private readonly resources = new Set<CopilotPoolResource>();
  private readonly pool: Pool<CopilotPoolResource>;
  private readonly requestTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly shutdownTimeoutMs: number;
  private resourcesCreated = 0;
  private sessionsCreated = 0;
  private sessionsDeleted = 0;
  private shutdownPromise?: Promise<void>;

  constructor(tokenClient: Pick<TokenManagerClient, "acquireToken"> = new TokenManagerClient()) {
    this.tokenClient = tokenClient;
    const max = positiveInt("PORTAL_COPILOT_POOL_SIZE", DEFAULT_POOL_SIZE);
    const acquireTimeoutMillis = positiveInt(
      "PORTAL_COPILOT_ACQUIRE_TIMEOUT_MS",
      DEFAULT_ACQUIRE_TIMEOUT_MS,
    );
    this.startupTimeoutMs = positiveInt(
      "PORTAL_COPILOT_STARTUP_TIMEOUT_MS",
      DEFAULT_STARTUP_TIMEOUT_MS,
    );
    this.requestTimeoutMs = positiveInt(
      "PORTAL_COPILOT_REQUEST_TIMEOUT_MS",
      DEFAULT_REQUEST_TIMEOUT_MS,
    );
    this.shutdownTimeoutMs = positiveInt(
      "PORTAL_COPILOT_SHUTDOWN_TIMEOUT_MS",
      DEFAULT_SHUTDOWN_TIMEOUT_MS,
    );

    this.pool = new Pool<CopilotPoolResource>({
      min: 0,
      max,
      acquireTimeoutMillis,
      // createResource owns the startup deadline and force-stops a partial
      // client before rejecting. Keep Tarn's outer deadline longer so it never
      // abandons a creator that is still cleaning up and starts a replacement
      // beyond the configured pool maximum.
      createTimeoutMillis:
        this.startupTimeoutMs + this.shutdownTimeoutMs + 1_000,
      destroyTimeoutMillis: this.shutdownTimeoutMs,
      idleTimeoutMillis: positiveInt(
        "PORTAL_COPILOT_IDLE_TIMEOUT_MS",
        DEFAULT_IDLE_TIMEOUT_MS,
      ),
      reapIntervalMillis: 1_000,
      createRetryIntervalMillis: 500,
      propagateCreateError: true,
      create: () => this.createResource(),
      validate: (resource) => resource.healthy,
      destroy: (resource) => this.destroyResource(resource),
      log: (message) => console.warn(`[portal-copilot-pool] ${message}`),
    });

    this.pool.on("createFail", (_eventId, error) => {
      console.warn(`[portal-copilot-pool] create failed: ${errorText(error)}`);
    });
    this.pool.on("acquireFail", (_eventId, error) => {
      console.warn(`[portal-copilot-pool] acquire failed: ${errorText(error)}`);
    });
  }

  stats(): CopilotPoolStats {
    return {
      used: this.pool.numUsed(),
      free: this.pool.numFree(),
      pendingAcquires: this.pool.numPendingAcquires(),
      pendingCreates: this.pool.numPendingCreates(),
      resources: this.resources.size,
      resourcesCreated: this.resourcesCreated,
      sessionsCreated: this.sessionsCreated,
      sessionsDeleted: this.sessionsDeleted,
    };
  }

  async complete(request: CopilotCompletionRequest): Promise<string> {
    if (this.shutdownPromise) {
      throw new Error("Copilot SDK pool is shutting down");
    }

    let providerSelected = false;
    try {
      return await withRetry(
        async () => {
          const resource = await this.pool.acquire().promise;
          providerSelected = true;
          return this.completeOnce(resource, request);
        },
        {
          maxRetries: 2,
          baseDelayMs: 500,
          maxDelayMs: 5_000,
          isRetryable: (error) => !this.shutdownPromise && isRetryableCopilotError(error),
          onRetry: (error: unknown, attempt: number) => {
            console.warn(
              `[portal-copilot] completion attempt ${attempt} failed: ${errorText(error)}`,
            );
          },
        },
      );
    } catch (error) {
      // Only initial credential discovery can fall through to a REST provider.
      // Failed credential discovery on a transport retry is still a Copilot failure.
      if (!providerSelected && error instanceof CopilotCredentialUnavailableError) throw error;
      throw new Error(`Copilot SDK request failed: ${errorText(error)}`, {
        cause: error,
      });
    }
  }

  shutdown(): Promise<void> {
    return this.shutdownPromise ??= this.drain();
  }

  private async drain(): Promise<void> {
    try {
      await withTimeout(
        this.pool.destroy(),
        this.shutdownTimeoutMs,
        `Copilot SDK pool did not drain within ${this.shutdownTimeoutMs}ms`,
      );
    } catch (error) {
      console.warn(`[portal-copilot-pool] graceful shutdown failed: ${errorText(error)}`);
    }

    // Tarn can finish (or time out) while a destroyer is still running.
    // Join the original retirement; a second SDK stop can't confirm its exit.
    await withTimeout(
      Promise.all([...this.resources].map((resource) => this.destroyResource(resource, true))),
      this.shutdownTimeoutMs,
      `Copilot SDK runtime cleanup did not finish within ${this.shutdownTimeoutMs}ms`,
    );
    console.log("[portal-copilot-pool] shutdown complete");
  }

  private async createResource(): Promise<CopilotPoolResource> {
    let token: string;
    try {
      token = await this.tokenClient.acquireToken("copilot-sdk");
    } catch (error) {
      throw new CopilotCredentialUnavailableError(
        `No Copilot SDK credential is available: ${errorText(error)}`,
        { cause: error },
      );
    }

    const rootDirectory = await mkdtemp(join(tmpdir(), "scope-portal-copilot-"));
    const workingDirectory = join(rootDirectory, "workspace");
    const baseDirectory = join(rootDirectory, "copilot-home");
    await Promise.all([
      mkdir(workingDirectory, { recursive: true }),
      mkdir(baseDirectory, { recursive: true }),
    ]);

    const client = new CopilotClient({
      gitHubToken: token,
      useLoggedInUser: false,
      mode: "empty",
      workingDirectory,
      baseDirectory,
      enableRemoteSessions: false,
      sessionIdleTimeoutSeconds: 60,
      logLevel: "warning",
      env: sanitizedRuntimeEnv(),
    });
    const resource: CopilotPoolResource = {
      client,
      rootDirectory,
      defaultModel: "",
      availableModels: new Set(),
      healthy: true,
    };
    this.resources.add(resource);
    this.resourcesCreated += 1;

    try {
      const models = await withTimeout(
        (async () => {
          await client.start();
          await client.ping("scope-portal-ai-ready");
          return client.listModels();
        })(),
        this.startupTimeoutMs,
        `Copilot CLI startup did not finish within ${this.startupTimeoutMs}ms`,
      );
      const preferred = [
        "gpt-5.4-mini",
        "gpt-5.4",
        "gpt-5.1",
        "gpt-5-mini",
      ];
      resource.availableModels = new Set(models.map((model) => model.id));
      resource.defaultModel =
        preferred.find((id) => resource.availableModels.has(id)) ||
        models[0]?.id ||
        "";
      if (!resource.defaultModel) {
        throw new Error("Copilot SDK returned no available models");
      }
      console.log(
        `[portal-copilot-pool] started pooled Copilot CLI runtime defaultModel=${resource.defaultModel}`,
      );
      return resource;
    } catch (error) {
      resource.healthy = false;
      await this.destroyResource(resource, true);
      if (isCopilotCredentialFailure(error)) {
        throw new CopilotCredentialUnavailableError(
          `Copilot SDK credential cannot provide Portal AI completions: ${errorText(error)}`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  private async completeOnce(
    resource: CopilotPoolResource,
    request: CopilotCompletionRequest,
  ): Promise<string> {
    const model = request.model || resource.defaultModel;
    if (!resource.availableModels.has(model)) {
      // Configuration errors do not poison a healthy credential or start inference.
      this.pool.release(resource);
      throw new UnsupportedCopilotModelError(
        `Unsupported Copilot model ${JSON.stringify(model)}: not in this credential's available models`,
      );
    }

    let session: CopilotSession | undefined;
    let unsubscribe: (() => void) | undefined;
    let reusable = true;
    let fullResponse = "";

    const respond = async (): Promise<string> => {
      session = await resource.client.createSession({
        sessionId: randomUUID(),
        model,
        streaming: true,
        systemMessage: { mode: "replace", content: request.systemPrompt },
        availableTools: [],
        excludedTools: ["builtin:*", "mcp:*"],
        tools: [],
        mcpServers: {},
        skillDirectories: [],
        customAgents: [],
        enableConfigDiscovery: false,
        skipCustomInstructions: true,
        requestCanvasRenderer: false,
        requestExtensions: false,
        enableMcpApps: false,
        enableSessionTelemetry: false,
        includeSubAgentStreamingEvents: false,
        mcpOAuthTokenStorage: "in-memory",
        onPermissionRequest: denyPermissions,
      });
      // Creation can settle after the caller timed out. Never send that prompt.
      if (!resource.healthy) throw new Error("Copilot SDK lease was retired");
      this.sessionsCreated += 1;

      unsubscribe = session.on("assistant.message_delta", (event) => {
        fullResponse += event.data.deltaContent;
      });

      const response = await session.sendAndWait(
        { prompt: request.userPrompt },
        this.requestTimeoutMs,
      );
      const content = fullResponse.trim() || response?.data.content?.trim() || "";
      if (!content) {
        throw new Error("Copilot SDK returned an empty response");
      }
      return content;
    };

    let expired = false;
    try {
      return await withTimeout(
        respond(),
        this.requestTimeoutMs,
        new CopilotResponseDeadlineError(`Copilot SDK response deadline exceeded (${this.requestTimeoutMs}ms)`),
      );
    } catch (error) {
      expired = isResponseDeadline(error);
      const text = errorText(error).toLowerCase();
      reusable = !expired && !(
        isCopilotCredentialFailure(error) ||
        text.includes("protocol") || text.includes("connection") || text.includes("process exited")
      );
      throw error;
    } finally {
      unsubscribe?.();

      if (!expired && session) {
        try {
          await withTimeout(
            session.disconnect(),
            this.shutdownTimeoutMs,
            "Copilot session disconnect timed out",
          );
          await withTimeout(
            resource.client.deleteSession(session.sessionId),
            this.shutdownTimeoutMs,
            "Copilot session deletion timed out",
          );
          this.sessionsDeleted += 1;
        } catch (error) {
          reusable = false;
          console.warn(`[portal-copilot] session cleanup failed: ${errorText(error)}`);
        }
      }

      if (reusable) {
        try {
          await withTimeout(
            resource.client.ping("scope-portal-ai-health"),
            5_000,
            "Copilot CLI health check timed out",
          );
        } catch (error) {
          reusable = false;
          console.warn(`[portal-copilot] health check failed: ${errorText(error)}`);
        }
      }

      if (expired) {
        // Quarantine synchronously. The caller does not wait on another RPC or
        // on teardown; Tarn cannot validate this lease for a subsequent caller.
        resource.healthy = false;
        void this.destroyResource(resource, true)
          .catch((error: unknown) => console.warn(`[portal-copilot] deadline cleanup failed: ${errorText(error)}`))
          .finally(() => this.pool.release(resource));
      } else if (reusable) {
        this.pool.release(resource);
      } else {
        resource.healthy = false;
        try {
          await this.destroyResource(resource, true);
        } finally {
          this.pool.release(resource);
        }
      }
    }
  }

  private destroyResource(
    resource: CopilotPoolResource,
    force = false,
  ): Promise<void> {
    resource.healthy = false;
    return resource.retirement ??= this.stopResource(resource, force);
  }

  private async stopResource(resource: CopilotPoolResource, force: boolean): Promise<void> {
    if (force) {
      // SDK 1.0.1 requests SIGKILL but does not confirm delivery or OS exit.
      await withTimeout(
        resource.client.forceStop(),
        this.shutdownTimeoutMs,
        `Copilot CLI force-stop did not finish within ${this.shutdownTimeoutMs}ms`,
      );
    } else {
      // stop() drops the kill handle before waiting for exit. If the drain
      // times out, leave this wait and the directory intact until it settles.
      const errors = await resource.client.stop();
      if (errors.length) throw new AggregateError(errors, "Copilot CLI graceful stop failed");
    }
    await rm(resource.rootDirectory, { recursive: true, force: true });
    this.resources.delete(resource);
  }
}

let sharedPool: PortalCopilotClientPool | undefined;

export function getPortalCopilotClientPool(): PortalCopilotClientPool {
  sharedPool ??= new PortalCopilotClientPool();
  return sharedPool;
}

export async function shutdownPortalCopilotClientPool(): Promise<void> {
  const pool = sharedPool;
  await pool?.shutdown();
  if (sharedPool === pool) sharedPool = undefined;
}

/** @internal */
export function setPortalCopilotClientPoolForTests(
  pool: PortalCopilotClientPool | undefined,
): void {
  sharedPool = pool;
}
