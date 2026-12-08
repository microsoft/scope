// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { CodingAgentQueueProcessor, WorkerProcessor, WorkerProcessorOptions, WorkerResult, QueueProcessorConfig, LogEvent, WorkerLogFn, TokenManagerClient, createProxyClient, isProxyEnabled, type ProxyClient, McpGatewayClient, McpServerConfig, KubedockClient, createFreshWorkspace, cleanupWorkspaces } from "shared";
import { initTelemetry, trackMetric, trackTrace, trackEvent } from "telemetry";
import { runACPSession } from "./acp-client.js";
import dotenv from "dotenv";
import { pathToFileURL } from "node:url";
import {
  assertNoPublishChannelCollision,
  createConcealedStore,
  interpolateMcpServerConfigs,
  runResourceSetups,
  runResourceTeardowns,
  type ResourceConfig,
  type ResourceRunOutcome,
} from "shared";

dotenv.config();

// Initialize telemetry before any other setup
initTelemetry(process.env.WORKER_NAME || "coder-acp-claude-code");

const WORKER_NAME = process.env.WORKER_NAME || "coder-acp-claude-code";
const tokenClient = new TokenManagerClient();
const AGENT_VERSION =
  process.env.SCOPE_AGENT_VERSION ||
  `claude-agent-acp-${process.env.CLAUDE_CODE_ACP_VERSION || "unknown"}-sdk-${process.env.CLAUDE_AGENT_SDK_VERSION || "unknown"}`;

/**
 * Detect the first structured "AI turn" signal from a subprocess log line.
 */
function isFirstAiCallSignal(msg: string): boolean {
  if (msg.includes("createTurn")) return true;
  const trimmed = msg.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "object" && parsed !== null && typeof parsed.type === "string";
    } catch {
      return false;
    }
  }
  return false;
}

export class ClaudeCodeProcessor implements WorkerProcessor {
  readonly workerName = WORKER_NAME;
  readonly skillAgentType = "claude-code" as const;
  workspacePath: string | undefined = undefined;
  private gateway: McpGatewayClient | null = null;
  private mcpConfigs: McpServerConfig[] = [];
  private static coldStartTracked = false;
  private kubedock: KubedockClient | null = null;
  private provisionedResources: ResourceConfig[] = [];
  private resourceEnv: Record<string, string> = {};
  private concealedNames: string[] = [];
  /** Outlives setup so resource-installed wrappers can read it during agent turns. */
  private concealedStore: Awaited<ReturnType<typeof createConcealedStore>> | null = null;
  private resourceOutcomes: ResourceRunOutcome[] = [];
  private mcpRegistered = false;

  getRunObservations(): { resources: ResourceRunOutcome[]; mcpRegistered: boolean } {
    return { resources: this.resourceOutcomes, mcpRegistered: this.mcpRegistered };
  }

  getAgentVersion(): string {
    return AGENT_VERSION;
  }

  getComponentVersions(): Record<string, string> {
    return {
      ...(process.env.CLAUDE_CODE_ACP_VERSION ? { CLAUDE_CODE_ACP_VERSION: process.env.CLAUDE_CODE_ACP_VERSION } : {}),
      ...(process.env.CLAUDE_AGENT_SDK_VERSION ? { CLAUDE_AGENT_SDK_VERSION: process.env.CLAUDE_AGENT_SDK_VERSION } : {}),
    };
  }

  async setup(log: WorkerLogFn, options?: WorkerProcessorOptions): Promise<void> {
    this.workspacePath = createFreshWorkspace();
    await log("info", "Fresh workspace created", { workspacePath: this.workspacePath });

    // Purge orphan containers from previous runs (crash recovery)
    if (KubedockClient.isEnabled()) {
      this.kubedock = new KubedockClient();
      try {
        const purged = await this.kubedock.purgeContainers();
        if (purged > 0) await log("info", "Purged orphan containers from previous run", { count: purged });
      } catch (err) {
        await log("warn", `Failed to purge orphan containers — continuing anyway`, { error: String(err) });
      }
    }

    this.mcpConfigs = options?.mcpServerConfigs ?? [];
    this.resourceEnv = {};
    this.concealedNames = [];
    this.resourceOutcomes = [];
    this.mcpRegistered = false;

    // Resources must be ready before MCP registration opens connections to them.
    const resources = options?.resourceConfigs ?? [];
    if (resources.length > 0) {
      this.concealedStore = await createConcealedStore();
      const publicValues: Record<string, string> = {};
      try {
        for (const resource of resources) {
          const outcome: ResourceRunOutcome = {
            ref: resource.ref,
            slug: resource.slug,
            revisionId: resource.revisionId,
            setupSucceeded: false,
            published: [],
            ...(resource.params ? { params: resource.params } : {}),
          };
          this.resourceOutcomes.push(outcome);
          const { values, concealed } = await runResourceSetups([resource], {
            cwd: this.workspacePath,
            env: {
              WORKER_NAME: this.workerName,
              ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
            },
            log: (level, message) => log(level, message),
            concealedEnvPath: this.concealedStore.path,
            // Track before execution: even a failing script may have provisioned state.
            onProvisioned: (attempted) => this.provisionedResources.push(attempted),
          });
          Object.assign(publicValues, values);
          assertNoPublishChannelCollision(publicValues, concealed);
          this.resourceEnv = { ...publicValues, ...concealed };
          this.concealedNames = Object.keys(concealed);
          outcome.setupSucceeded = true;
          outcome.published = resource.exports;
        }
      } catch (error) {
        const outcome = this.resourceOutcomes.at(-1);
        const message = error instanceof Error ? error.message : String(error);
        if (outcome) outcome.error = message;
        await log("error", `Resource setup failed: ${message}`);
        await this.releaseResources(log);
        throw error;
      }
    }

    if (this.mcpConfigs.length > 0) {
      if (!McpGatewayClient.isEnabled()) {
        throw new Error("MCP servers configured but MCP_GATEWAY_URL is not set — cannot proceed without gateway");
      }
      // Secret hydration has already completed in the queue processor.
      this.mcpConfigs = interpolateMcpServerConfigs(this.mcpConfigs, this.resourceEnv);
      this.gateway = new McpGatewayClient();
      await log("info", "Registering MCP servers with gateway", { count: this.mcpConfigs.length, servers: this.mcpConfigs.map((s) => s.name) });
      await this.gateway.purgeAll();
      for (const config of this.mcpConfigs) {
        await this.gateway.registerServer(config);
        this.mcpRegistered = true;
      }
    }
  }

  /** Release attempted resources once, including partially failed setups. */
  private async releaseResources(log: WorkerLogFn): Promise<void> {
    const resources = this.provisionedResources;
    this.provisionedResources = [];
    for (const outcome of this.resourceOutcomes) {
      if (resources.some((resource) => resource.revisionId === outcome.revisionId)) {
        outcome.teardownRan = true;
      }
    }
    try {
      await runResourceTeardowns(resources, {
        cwd: this.workspacePath ?? process.cwd(),
        env: {
          WORKER_NAME: this.workerName,
          ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
        },
        log: (level, message) => log(level, message),
        concealedEnvPath: this.concealedStore?.path,
      });
    } finally {
      await this.concealedStore?.dispose();
      this.concealedStore = null;
      this.resourceEnv = {};
      this.concealedNames = [];
    }
  }

  async teardown(log: WorkerLogFn): Promise<void> {
    // Teardown scripts still need their containers and the concealed store.
    await this.releaseResources(log);

    // Clean up containers spawned during this run
    if (this.kubedock) {
      try {
        const removed = await this.kubedock.purgeContainers();
        if (removed > 0) await log("info", "Cleaned up containers from run", { count: removed });
      } catch (err) {
        await log("warn", `Failed to clean up containers — will be purged on next run`, { error: String(err) });
      }
      this.kubedock = null;
    }

    if (this.gateway && this.mcpConfigs.length > 0) {
      await Promise.all(this.mcpConfigs.map((c) =>
        this.gateway!.deregisterServer(c.slug).catch((err) => {
          log("warn", `Failed to deregister MCP server "${c.name}" (${c.slug}) — will be purged on next run`, { error: String(err) });
        })
      ));
      this.gateway = null;
    }
    try {
      cleanupWorkspaces();
      await log("info", "Workspaces directory cleaned");
    } catch (error) {
      await log("warn", `Failed to clean workspaces directory: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.workspacePath = undefined;
    this.mcpConfigs = [];
  }

  async processMessage(
    message: string,
    log: (level: LogEvent["level"], message: string, data?: Record<string, unknown>) => Promise<void>,
    options?: WorkerProcessorOptions
  ): Promise<WorkerResult> {
    const runStartTime = Date.now();
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const workerType = WORKER_NAME;
    let firstAiCallTracked = false;
    let lastProtocolEventTime = Date.now();

    // Periodically emit subprocess idle gaps during active runs
    const idleMonitor = setInterval(() => {
      const gapMs = Date.now() - lastProtocolEventTime;
      if (gapMs > 60_000) {
        trackMetric({
          name: "worker.subprocess_idle_s",
          value: gapMs / 1000,
          properties: { runId, workerType },
        });
      }
    }, 30_000);

    const skillConfigs = options?.skillConfigs ?? [];
    await log("info", "Starting Claude Code ACP processor", {
      inputLength: message.length,
      model: options?.model,
      reasoningEffort: options?.reasoningEffort,
      mcpServerCount: this.mcpConfigs.length,
      mcpServers: this.mcpConfigs.map((s) => ({ name: s.name, type: s.type, url: s.url })),
      skillCount: skillConfigs.length,
      skills: skillConfigs.map((s) => s.name),
    });

    trackEvent({
      name: "worker.run_started",
      properties: { runId, workerType, model: options?.model || "default" },
    });

    // Proxy integration — start recording if enabled
    let devProxy: ProxyClient | null = null;
    if (isProxyEnabled()) {
      const proxy = createProxyClient();
      try {
        await log("info", `Proxy enabled [${proxy.backend}] — waiting for sidecar to be ready...`);
        await proxy.waitForReady();
        const certPath = process.env.NODE_EXTRA_CA_CERTS || "/tmp/dev-proxy-ca.crt";
        await proxy.downloadCertificate(certPath);
        await log("info", "Proxy CA cert installed", { certPath });
        await proxy.startRecording();
        devProxy = proxy;
        await log("info", `Proxy recording started [${proxy.backend}]`, { proxyUrl: proxy.proxyUrl });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        await log("warn", `DevProxy setup failed, continuing without HAR capture: ${msg}`);
        devProxy = null;
      }
    }

    try {
      // Acquire token dynamically (env var fallback or Token Manager)
      // Prefer OAuth tokens over API keys
      const tokenResponse = await tokenClient.acquireTokenFull("claude-code-cli", "anthropic-oauth");
      const isOAuth = tokenResponse.keyType === "anthropic-oauth";
      const envVarName = isOAuth ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY";
      await log("info", `Acquired ${envVarName}`, {
        preview: `${tokenResponse.value.substring(0, 7)}...(${tokenResponse.value.length} chars)`,
        keyType: tokenResponse.keyType,
      });

      // Run ACP session with Claude Code
      const env: Record<string, string> = {
        ...Object.fromEntries(
          Object.entries(this.resourceEnv).filter(([name]) => !this.concealedNames.includes(name)),
        ),
        // Resource exports must not replace the agent's real authentication.
        ANTHROPIC_API_KEY: "",
        CLAUDE_CODE_OAUTH_TOKEN: "",
        [envVarName]: tokenResponse.value,
        ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
      };
      if (options?.model) {
        env.ANTHROPIC_MODEL = options.model;
      }
      // When proxy is active, ensure the subprocess routes through the proxy
      if (devProxy) {
        const existingNodeOptions = process.env.NODE_OPTIONS || "";
        env.NODE_OPTIONS = [existingNodeOptions, "--use-env-proxy"].filter(Boolean).join(" ");
        env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
        const gatewayHost = process.env.MCP_GATEWAY_URL ? new URL(process.env.MCP_GATEWAY_URL).hostname : null;
        const noProxy = ["localhost", "127.0.0.1", ...(gatewayHost ? [gatewayHost] : [])].join(",");
        env.NO_PROXY = noProxy;
        env.no_proxy = noProxy;
        // Use session-scoped proxy URL so the gateway can resolve the exact session
        // from the Proxy-Authorization header instead of relying on IP-based lookup.
        env.HTTP_PROXY = devProxy.proxyUrl;
        env.HTTPS_PROXY = devProxy.proxyUrl;
        env.http_proxy = devProxy.proxyUrl;
        env.https_proxy = devProxy.proxyUrl;
      } else if (!isProxyEnabled()) {
        // Proxy not configured — clear proxy vars so subprocess makes direct calls
        env.HTTP_PROXY = "";
        env.HTTPS_PROXY = "";
        env.http_proxy = "";
        env.https_proxy = "";
        env.NODE_EXTRA_CA_CERTS = "";
      }
      // MCP gateway lifecycle is handled in setup()/teardown() — servers are already registered
      const result = await runACPSession(message, {
        command: "claude-agent-acp",
        args: [],
        env,
        cwd: this.workspacePath!,
        onLog: async (msg) => {
          lastProtocolEventTime = Date.now();
          if (!firstAiCallTracked && isFirstAiCallSignal(msg)) {
            firstAiCallTracked = true;
            trackMetric({
              name: "worker.first_ai_call_ms",
              value: Date.now() - runStartTime,
              properties: { runId, workerType },
            });
          }
          trackTrace({
            message: msg,
            severityLevel: "Verbose",
            properties: { runId, workerType },
          });
          await log("debug", msg);
        },
        mcpServers: this.gateway && this.mcpConfigs.length > 0
          ? [{ type: "http" as const, slug: "mcp-gateway", name: "mcp-gateway", url: this.gateway.mcpEndpoint }]
          : [],
        reasoningEffort: options?.reasoningEffort,
      });

      await log("info", "Claude Code processing complete", { 
        stopReason: result.stopReason,
        responseLength: result.response.length 
      });

      const runDurationMs = Date.now() - runStartTime;
      trackMetric({
        name: "worker.run_duration_ms",
        value: runDurationMs,
        properties: { runId, workerType, stopReason: result.stopReason },
      });

      if (!ClaudeCodeProcessor.coldStartTracked) {
        ClaudeCodeProcessor.coldStartTracked = true;
        trackMetric({
          name: "worker.cold_start_ms",
          value: process.uptime() * 1000,
          properties: { workerType },
        });
      }

      const subprocessIdleS = (Date.now() - lastProtocolEventTime) / 1000;
      trackMetric({
        name: "worker.subprocess_idle_s",
        value: subprocessIdleS,
        properties: { runId, workerType },
      });

      clearInterval(idleMonitor);

      const response = result.response || `[${this.workerName}] No response from Claude Code`;
      const { harFilePath, tokenUsage, aiCallCount } = devProxy
        ? await devProxy.stopAndCollectHar(log)
        : { harFilePath: null, tokenUsage: undefined, aiCallCount: undefined };
      return { response, ...(harFilePath && { harFilePath }), ...(tokenUsage && { tokenUsage }), ...(aiCallCount !== undefined && { aiCallCount }) };
    } catch (error) {
      if (devProxy) {
        const { harFilePath, aiCallCount } = await devProxy.stopAndCollectHar(log);
        if (harFilePath) {
          (error as any).harFilePath = harFilePath;
        }
        if (aiCallCount !== undefined) {
          (error as any).aiCallCount = aiCallCount;
        }
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      await log("error", `Claude Code processing failed: ${errorMessage}`);
      clearInterval(idleMonitor);
      throw error;
    }
  }
}

async function main(): Promise<void> {
  // K8s: MONGO_CONNECTION_STRING from secret, STORAGE_CONNECTION_STRING from secret, QUEUE_NAME from deployment env
  const config: QueueProcessorConfig = {
    mongoUri: process.env.MONGO_CONNECTION_STRING || process.env.MONGO_URI || "mongodb://localhost:27017",
    mongoDatabase: process.env.MONGO_DATABASE || "requests-db",
    mongoCollection: process.env.MONGO_COLLECTION || "requests",
    storageAccountName: process.env.AZURE_STORAGE_ACCOUNT_NAME || "",
    storageConnectionString: process.env.STORAGE_CONNECTION_STRING || process.env.AZURE_STORAGE_CONNECTION_STRING,
    queueName: process.env.QUEUE_NAME || process.env.AZURE_STORAGE_QUEUE_NAME || "queue-coder-acp-claude-code",
    batchSize: parseInt(process.env.BATCH_SIZE || "1", 10),
    pollIntervalMs: parseInt(process.env.POLL_INTERVAL_MS || "1000", 10),
    redisHost: process.env.REDIS_HOST || "",
    redisPort: parseInt(process.env.REDIS_PORT || "6379", 10),
    redisPassword: process.env.REDIS_PASSWORD || "",
    apiBaseUrl: process.env.SCOPE_MT_API_URL,
    tokenManagerUrl: process.env.TOKEN_MANAGER_URL,
    postProcessorQueueName: process.env.QUEUE_NAME_POST_PROCESSOR || "post-processor-queue",
  };

  const processor = new ClaudeCodeProcessor();
  const queueProcessor = new CodingAgentQueueProcessor(config, processor);

  await queueProcessor.start();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error("coder-acp-claude-code failed to start:", error);
    process.exit(1);
  });
}
