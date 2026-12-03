// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { isSafeHandlerId, isSchedulerControlToken, parseHandlerDocument, type ServiceHandlerDocument } from "shared";

/**
 * Maximum accepted request body size for the scheduler's HTTP endpoints.
 * Notify/register payloads are a few hundred bytes; 64 KB is a generous cap
 * that protects this singleton control-plane process from unbounded buffering
 * (and OOM) if a buggy caller streams a large body.
 */
export const MAX_BODY_BYTES = 64 * 1024;

/** Thrown by readJsonBody when the request body exceeds MAX_BODY_BYTES. */
class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeds ${maxBytes}-byte limit`);
    this.name = "PayloadTooLargeError";
  }
}

export interface NotifyHandler {
  onRunTerminal(requestId: string, runId: string): Promise<void>;
  onHandlerComplete(
    requestId: string,
    runId: string,
    handlerId: string,
    status: "done" | "failed",
    claimId: string,
  ): Promise<void>;
  registerHandler(doc: ServiceHandlerDocument): Promise<void>;
  onExperimentHandlerClaim?(
    input: ExperimentHandlerClaimRequest,
  ): Promise<number | null>;
  onExperimentHandlerComplete?(input: ExperimentHandlerCompleteRequest): Promise<boolean>;
}

interface RunTerminalRequest {
  requestId: string;
  runId: string;
}

interface HandlerCompleteRequest {
  requestId: string;
  runId: string;
  handlerId: string;
  status: "done" | "failed";
  claimId: string;
}

export interface ExperimentHandlerClaimRequest {
  projectId: string;
  experimentId: string;
  experimentExecutionId: string;
  executionVersion: number;
  handlerId: string;
  handlerVersion: number;
  claimToken: string;
}

export interface ExperimentHandlerCompleteRequest
  extends ExperimentHandlerClaimRequest {
  status: "done" | "failed";
  error?: string;
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: object,
  extraHeaders?: http.OutgoingHttpHeaders,
): void {
  res.writeHead(statusCode, { "Content-Type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(body));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseRunTerminalRequest(body: unknown): RunTerminalRequest | null {
  if (!isRecord(body)) {
    return null;
  }

  if (!isNonEmptyString(body.requestId) || !isNonEmptyString(body.runId)) {
    return null;
  }

  return {
    requestId: body.requestId,
    runId: body.runId,
  };
}

function parseHandlerCompleteRequest(body: unknown): HandlerCompleteRequest | null {
  if (!isRecord(body)) {
    return null;
  }

  if (
    !isNonEmptyString(body.requestId) ||
    !isNonEmptyString(body.runId) ||
    !isSafeHandlerId(body.handlerId) ||
    !isNonEmptyString(body.claimId) ||
    (body.status !== "done" && body.status !== "failed")
  ) {
    return null;
  }

  return {
    requestId: body.requestId,
    runId: body.runId,
    handlerId: body.handlerId,
    status: body.status,
    claimId: body.claimId,
  };
}

function parseExperimentHandlerCompleteRequest(
  body: unknown,
): ExperimentHandlerCompleteRequest | null {
  const claim = parseExperimentHandlerClaimRequest(body);
  if (!claim || !isRecord(body)) return null;
  if (
    (body.status !== "done" && body.status !== "failed") ||
    (body.error !== undefined && typeof body.error !== "string")
  ) {
    return null;
  }
  return {
    ...claim,
    status: body.status,
    ...(typeof body.error === "string" ? { error: body.error } : {}),
  };
}

function parseExperimentHandlerClaimRequest(
  body: unknown,
): ExperimentHandlerClaimRequest | null {
  if (!isRecord(body)) return null;
  if (
    !isNonEmptyString(body.projectId) ||
    !isNonEmptyString(body.experimentId) ||
    !isNonEmptyString(body.experimentExecutionId) ||
    !Number.isInteger(body.executionVersion) ||
    !isNonEmptyString(body.handlerId) ||
    !Number.isInteger(body.handlerVersion) ||
    !isNonEmptyString(body.claimToken)
  ) {
    return null;
  }
  return {
    projectId: body.projectId,
    experimentId: body.experimentId,
    experimentExecutionId: body.experimentExecutionId,
    executionVersion: body.executionVersion as number,
    handlerId: body.handlerId,
    handlerVersion: body.handlerVersion as number,
    claimToken: body.claimToken,
  };
}

function parseHandlerRegisterRequest(body: unknown): ServiceHandlerDocument | null {
  // The wire contract requires explicit edges, including [] for root handlers.
  if (!isRecord(body) || !Array.isArray(body.dependsOn)) return null;
  try {
    return parseHandlerDocument(body);
  } catch {
    return null;
  }
}

export function readJsonBody(
  req: http.IncomingMessage,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    // Fast path: reject an oversized declared Content-Length before reading any
    // body. Well-behaved clients (fetch/axios/http.request with a body) always
    // send it, so this catches the common case without buffering a single byte.
    const declaredLength = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      reject(new PayloadTooLargeError(maxBytes));
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = (): void => {
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
    };

    // Streaming guard: Content-Length may be absent (chunked) or lie, so also
    // enforce the cap as bytes arrive and bail the moment it is exceeded.
    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const rawBody = Buffer.concat(chunks).toString("utf-8").trim();
      if (rawBody.length === 0) {
        reject(new Error("Request body is required"));
        return;
      }
      try {
        resolve(JSON.parse(rawBody) as unknown);
      } catch (err) {
        reject(err);
      }
    };

    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

export interface HttpServerOptions {
  /** Max request body size in bytes. Defaults to MAX_BODY_BYTES (64 KB). */
  maxBodyBytes?: number;
}

/** Compare only the credential, with a case-insensitive HTTP authentication scheme. */
function hasBearer(header: string | undefined, expected: Buffer): boolean {
  if (!header || !/^Bearer /i.test(header)) return false;
  const supplied = Buffer.from(header.slice(7));
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

/** Accept a literal origin-form path and optional query, never a URL to resolve or normalize. */
function originPathname(target: string | undefined): string | null {
  if (!target?.startsWith("/") || target.startsWith("//")) return null;

  // RFC 3986 pchar, slash, and query delimiters; '%' must introduce an encoded byte.
  if (!/^(?:[A-Za-z0-9._~!$&'()*+,;=:@/?-]|%[0-9A-Fa-f]{2})+$/.test(target)) return null;
  const query = target.indexOf("?");
  return query < 0 ? target : target.slice(0, query);
}

export function createHttpServer(
  handler: NotifyHandler,
  options: HttpServerOptions = {},
): http.Server {
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const token = process.env.SCHEDULER_CONTROL_TOKEN;
  const expected = isSchedulerControlToken(token) ? Buffer.from(token) : undefined;
  return http.createServer(async (req, res) => {
    try {
      const method = req.method;
      const pathname = originPathname(req.url);
      if (pathname === null) {
        sendJson(res, 400, { error: "Invalid request target" }, { Connection: "close" });
        return;
      }

      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, { status: "ok", service: "scheduler" });
        return;
      }

      // Gate every POST before reading any body or invoking the dispatcher.
      if (method === "POST") {
        if (!expected) {
          sendJson(res, 503, { error: "Scheduler control is not configured" }, { Connection: "close" });
          return;
        }
        if (!hasBearer(req.headers.authorization, expected)) {
          sendJson(res, 401, { error: "Unauthorized" }, { "WWW-Authenticate": "Bearer", Connection: "close" });
          return;
        }
      }

      if (method === "POST" && pathname === "/notify/run-terminal") {
        const parsedBody = parseRunTerminalRequest(await readJsonBody(req, maxBodyBytes));
        if (!parsedBody) {
          sendJson(res, 400, { error: "requestId and runId are required" });
          return;
        }

        await handler.onRunTerminal(parsedBody.requestId, parsedBody.runId);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/notify/handler-complete") {
        const parsedBody = parseHandlerCompleteRequest(await readJsonBody(req, maxBodyBytes));
        if (!parsedBody) {
          sendJson(res, 400, {
            error: "requestId, runId, safe handlerId, status (done|failed), and claimId are required",
          });
          return;
        }

        await handler.onHandlerComplete(
          parsedBody.requestId,
          parsedBody.runId,
          parsedBody.handlerId,
          parsedBody.status,
          parsedBody.claimId,
        );
        sendJson(res, 200, { ok: true });
        return;
      }

      if (
        method === "POST" &&
        pathname === "/notify/experiment-handler-claim"
      ) {
        const parsedBody = parseExperimentHandlerClaimRequest(
          await readJsonBody(req, maxBodyBytes),
        );
        if (!parsedBody || !handler.onExperimentHandlerClaim) {
          sendJson(res, 400, {
            error:
              "Exact experiment execution, handler version, and claim token are required",
          });
          return;
        }
        const executionVersion =
          await handler.onExperimentHandlerClaim(parsedBody);
        if (executionVersion === null) {
          sendJson(res, 409, {
            error: "Stale experiment handler claim discarded",
          });
          return;
        }
        sendJson(res, 200, { ok: true, executionVersion });
        return;
      }

      if (
        method === "POST" &&
        pathname === "/notify/experiment-handler-complete"
      ) {
        const parsedBody = parseExperimentHandlerCompleteRequest(
          await readJsonBody(req, maxBodyBytes),
        );
        if (!parsedBody || !handler.onExperimentHandlerComplete) {
          sendJson(res, 400, {
            error:
              "Exact experiment execution, handler version, claim token, and terminal status are required",
          });
          return;
        }
        const completed =
          await handler.onExperimentHandlerComplete(parsedBody);
        if (!completed) {
          sendJson(res, 409, {
            error: "Stale experiment handler completion discarded",
          });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/handlers/register") {
        const parsedBody = parseHandlerRegisterRequest(await readJsonBody(req, maxBodyBytes));
        if (!parsedBody) {
          sendJson(res, 400, {
            error:
              "Invalid handler registration: check the handler and dependency IDs, positive integer version, Azure queue name, type, selector and autoBackfill",
          });
          return;
        }

        await handler.registerHandler(parsedBody);
        sendJson(res, 200, { ok: true, handlerId: parsedBody._id });
        return;
      }
    } catch (error) {
      // Body was not fully consumed — close the connection so leftover bytes
      // can't corrupt the next request on a keep-alive socket.
      if (error instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: "Request body too large" }, { Connection: "close" });
        return;
      }

      const message = error instanceof Error ? error.message : "Internal server error";
      const statusCode =
        message === "Request body is required" || error instanceof SyntaxError ? 400 : 500;

      sendJson(res, statusCode, {
        error:
          statusCode === 400
            ? "Invalid JSON request body"
            : "Internal server error",
      });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });
}
