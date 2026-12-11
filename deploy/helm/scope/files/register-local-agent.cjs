// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const { readFileSync } = require("node:fs");

/** Registers the image's public agent metadata through the existing API. */
async function main() {
  const { withRetry } = await import("shared");
  const agent = JSON.parse(readFileSync("agent.json", "utf8"));
  if (!agent || typeof agent !== "object" || typeof agent._id !== "string") {
    throw new Error("Image has no valid agent.json");
  }
  const version = process.env.SCOPE_AGENT_VERSION;
  const imageTag = process.env.SCOPE_LOCAL_IMAGE_TAG;
  const baseUrl = process.env.SCOPE_MT_API_URL;
  if (!version || !imageTag || !baseUrl || !process.env.QUEUE_NAME) {
    throw new Error("Agent registration requires version, image tag, API URL and queue");
  }
  const components = Object.fromEntries(
    ["COPILOT_CLI_VERSION", "CLAUDE_CODE_ACP_VERSION", "CLAUDE_AGENT_SDK_VERSION"]
      .filter(name => process.env[name])
      .map(name => [name, process.env[name]]),
  );
  const payloads = [
    ["/api/v1/agents", { ...agent, available: true }],
    [`/api/v1/agents/${encodeURIComponent(agent._id)}/versions`, {
      agentVersion: version,
      workerVersion: `${version}-${imageTag}`,
      components,
      gitCommit: process.env.GIT_COMMIT || "local",
      buildTime: process.env.BUILD_TIME || "local",
      imageTag,
      queueName: process.env.QUEUE_NAME,
    }],
  ];
  for (const [path, payload] of payloads) {
    await withRetry(async () => {
      const response = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) {
        const error = new Error(`Agent registration failed: HTTP ${response.status}: ${await response.text()}`);
        error.status = response.status;
        throw error;
      }
    }, {
      maxRetries: 5,
      baseDelayMs: 1000,
      isRetryable: error => error instanceof Error &&
        (!("status" in error) || error.status === 408 || error.status === 429 || error.status >= 500),
      onRetry: error => console.warn(error.message),
    });
  }
  console.log(`Registered ${agent._id}@${version}`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
