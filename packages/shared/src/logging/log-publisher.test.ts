// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { LogEvent } from "../types/types.js";
import type { RedisLogEvent } from "./log-publisher.js";

// ─── Import after mocks ────────────────────────────────────────────────────

const { LogPublisher } = await import("./log-publisher.js");

// ─── Mock objects ──────────────────────────────────────────────────────────

// ioredis is loaded via createRequire() so vi.mock("ioredis") is bypassed.
// We replace the redis instance on each publisher after construction.

const mockRedis = {
  publish: vi.fn().mockResolvedValue(1),
  quit: vi.fn().mockResolvedValue(undefined),
  on: vi.fn(),
  disconnect: vi.fn(),
};

const mockAppendLogEvent = vi.fn().mockResolvedValue(undefined);

const mockBlobStorage = {
  appendLogEvent: mockAppendLogEvent,
} as any;

// ─── Helpers ───────────────────────────────────────────────────────────────

function makePublisher() {
  const publisher = new LogPublisher(
    { redisHost: "127.0.0.1", redisPort: 1, redisPassword: "" },
    mockBlobStorage,
    "test-worker",
  );
  // vi.mock("ioredis") doesn't intercept createRequire-based CJS imports.
  // Disconnect the real ioredis instance to stop background reconnection,
  // then replace both redis and the circuit breaker with synchronous mocks.
  (publisher as any).redis?.disconnect?.();
  (publisher as any).redis = mockRedis;
  (publisher as any).redisBreaker = {
    execute: async (fn: () => Promise<unknown>) => fn(),
    state: "closed",
    onStateChange: vi.fn(),
  };
  return publisher;
}

// ─── Tests ─────────────────────────────────────────────────────────────────

describe("LogPublisher", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAppendLogEvent.mockResolvedValue(undefined);
    mockRedis.publish.mockResolvedValue(1);
  });

  describe("publish()", () => {
    it("publishes to Redis on the correct channel", async () => {
      const publisher = makePublisher();
      await publisher.publish("run-abc", "attempt-1", "info", "hello");

      expect(mockRedis.publish).toHaveBeenCalledOnce();
      const [channel, payload] = mockRedis.publish.mock.calls[0];
      expect(channel).toBe("logs:run-abc");
      const parsed: RedisLogEvent = JSON.parse(payload);
      expect(parsed.message).toBe("hello");
      expect(parsed.level).toBe("info");
      expect(parsed.source).toBe("test-worker");
      expect(parsed.routingRunId).toBe("attempt-1");
      expect(parsed).not.toHaveProperty("data");
    });

    it("persists the log event via appendLogEvent under the per-attempt path", async () => {
      const publisher = makePublisher();
      await publisher.publish("run-abc", "attempt-1", "warn", "something happened");

      expect(mockAppendLogEvent).toHaveBeenCalledOnce();
      const [requestId, runId, event] = mockAppendLogEvent.mock.calls[0];
      expect(requestId).toBe("run-abc");
      expect(runId).toBe("attempt-1");
      expect(event.message).toBe("something happened");
      expect(event.level).toBe("warn");
    });

    it("keeps application run IDs intact in both transport and storage", async () => {
      const publisher = makePublisher();
      const data = { runId: "member-run", key: "value" };
      await publisher.publish("run-abc", "attempt-1", "info", "msg", data);

      const event: LogEvent = mockAppendLogEvent.mock.calls[0][2];
      expect(event.data).toEqual(data);
      expect(event).not.toHaveProperty("routingRunId");
      const published: RedisLogEvent = JSON.parse(mockRedis.publish.mock.calls[0][1]);
      expect(published).toEqual({ ...event, routingRunId: "attempt-1" });
    });

    it("does not throw when Redis publish fails", async () => {
      mockRedis.publish.mockRejectedValue(new Error("Redis connection refused"));
      const publisher = makePublisher();

      await expect(publisher.publish("run-abc", "attempt-1", "info", "msg")).resolves.toBeUndefined();
      expect(mockAppendLogEvent).toHaveBeenCalledOnce();
    });

    it("does not throw when blob storage append fails", async () => {
      const err = Object.assign(new Error("BlobServiceError"), { statusCode: 500 });
      mockAppendLogEvent.mockRejectedValue(err);
      const publisher = makePublisher();

      await expect(publisher.publish("run-abc", "attempt-1", "info", "msg")).resolves.toBeUndefined();
    });
  });

  describe("close()", () => {
    it("calls redis.quit()", async () => {
      const publisher = makePublisher();
      await publisher.close();
      expect(mockRedis.quit).toHaveBeenCalledOnce();
    });
  });
});
