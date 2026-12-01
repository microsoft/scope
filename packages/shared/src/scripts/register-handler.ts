// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Generic post-process handler registration script.
 *
 * Replaces the per-worker, inlined `register-version.ts` scripts that wrote
 * directly to MongoDB. Reads a declarative `handler.yaml` (path from
 * HANDLER_YAML_PATH) and POSTs it to the scheduler's
 * `POST /handlers/register` endpoint (the scheduler owns the `services`
 * collection). Used identically by docker-compose init services and the K8s
 * registration Jobs.
 *
 * Mirrors the coding-agent registration pattern (`agent.yaml` →
 * `POST /api/v1/agents`).
 *
 * Environment:
 *   HANDLER_YAML_PATH  Path to the handler.yaml file (required)
 *   SCHEDULER_URL      Base URL of the scheduler HTTP server, e.g.
 *                      http://scheduler:8080 (required)
 *   SCHEDULER_CONTROL_TOKEN  Shared credential for scheduler mutations (required)
 */
import { readHandlerDocument } from "../handler-document.js";
import { schedulerControlHeaders } from "../scheduler-control.js";
export { parseHandlerDocument } from "../handler-document.js";
import type { ServiceHandlerDocument } from "../types/types.js";

const HEALTH_RETRIES = 30;
const HEALTH_DELAY_MS = 3_000;
const POST_RETRIES = 10;
const POST_DELAY_MS = 3_000;

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForScheduler(schedulerUrl: string): Promise<void> {
  for (let attempt = 1; attempt <= HEALTH_RETRIES; attempt++) {
    try {
      const res = await fetch(`${schedulerUrl}/health`, { signal: AbortSignal.timeout(5_000) });
      if (res.ok) {
        return;
      }
    } catch {
      // not ready yet
    }
    console.log(
      `[register-handler] Scheduler not ready (attempt ${attempt}/${HEALTH_RETRIES}), retrying in ${HEALTH_DELAY_MS}ms...`,
    );
    await delay(HEALTH_DELAY_MS);
  }
  throw new Error(`Scheduler did not become healthy at ${schedulerUrl}`);
}

async function postRegistration(
  schedulerUrl: string,
  doc: ServiceHandlerDocument,
  headers: ReturnType<typeof schedulerControlHeaders>,
): Promise<void> {
  for (let attempt = 1; attempt <= POST_RETRIES; attempt++) {
    try {
      const res = await fetch(`${schedulerUrl}/handlers/register`, {
        method: "POST",
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
        body: JSON.stringify(doc),
      });
      if (res.ok) {
        return;
      }
      // Discard the response without logging potentially sensitive or arbitrary text.
      await res.body?.cancel();
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        throw new RegistrationRejectedError(`Registration rejected: HTTP ${res.status}`);
      }
      console.log(
        `[register-handler] Register failed (attempt ${attempt}/${POST_RETRIES}): HTTP ${res.status}`,
      );
    } catch (err) {
      if (err instanceof RegistrationRejectedError) throw err;
      console.log(
        `[register-handler] Register error (attempt ${attempt}/${POST_RETRIES}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    await delay(POST_DELAY_MS);
  }
  throw new Error(`Failed to register handler ${doc._id} after ${POST_RETRIES} attempts`);
}

/** Caller errors must fail the registration job rather than retrying the same document. */
class RegistrationRejectedError extends Error {}

export async function registerHandlerFromYaml(
  yamlPath: string,
  schedulerUrl: string,
): Promise<ServiceHandlerDocument> {
  const headers = schedulerControlHeaders();
  const doc = readHandlerDocument(yamlPath);

  console.log(
    `[register-handler] Registering ${doc._id} (version=${doc.version}, queue=${doc.queue}) at ${schedulerUrl}`,
  );

  await waitForScheduler(schedulerUrl);
  await postRegistration(schedulerUrl, doc, headers);

  console.log(`[register-handler] Registered ${doc._id} successfully`);
  return doc;
}

async function main(): Promise<void> {
  const yamlPath = process.env.HANDLER_YAML_PATH;
  const schedulerUrl = process.env.SCHEDULER_URL;

  if (!yamlPath) {
    throw new Error("HANDLER_YAML_PATH is required");
  }
  if (!schedulerUrl) {
    throw new Error("SCHEDULER_URL is required");
  }

  await registerHandlerFromYaml(yamlPath, schedulerUrl.replace(/\/+$/, ""));
}

// Only run when executed directly (not when imported by tests).
const isDirectRun =
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isDirectRun) {
  main().catch((err) => {
    console.error("[register-handler] Fatal error:", err);
    process.exit(1);
  });
}
