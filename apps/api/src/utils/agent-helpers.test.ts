// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Collection } from "mongodb";
import type { CodingAgentDocument } from "shared";
import { describe, expect, it, vi } from "vitest";
import {
  requestedAgentCapabilities,
  validateAgentTarget,
  type ValidateAgentTargetOptions,
} from "./agent-helpers.js";

/** Build a runnable registry entry; overrides replace whole top-level fields. */
function agent(
  overrides: Partial<CodingAgentDocument> = {},
): CodingAgentDocument {
  return {
    _id: "worker",
    name: "Worker",
    available: true,
    supportedModels: ["model-a", "model-b"],
    defaultModel: "model-a",
    versions: [
      {
        agentVersion: "v1",
        workerVersion: "v1-build",
        components: {},
        gitCommit: "abcdef0",
        buildTime: "20260101T000000Z",
        imageTag: "v1-build",
        queueName: "queue-worker",
        status: "active",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    ],
    createdAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

/** Validate against a collection whose only lookup returns `document`. */
function validate(
  document: CodingAgentDocument | null,
  options: Partial<ValidateAgentTargetOptions> = {},
) {
  const findOne = vi.fn().mockResolvedValue(document);
  const collection = { findOne } as unknown as Collection<CodingAgentDocument>;

  return validateAgentTarget(collection, { workerType: "worker", ...options });
}

describe("validateAgentTarget", () => {
  it.each([
    ["an unregistered", null, 404, "agent_not_found"],
    ["a deleted", agent({ deletedAt: new Date() }), 404, "agent_deleted"],
    ["an unavailable", agent({ available: false }), 400, "agent_unavailable"],
  ])("rejects %s agent", async (_label, document, status, errorCode) => {
    await expect(validate(document)).resolves.toMatchObject({
      ok: false,
      status,
      errorCode,
    });
  });

  it("applies the default model and returns the advertised queue", async () => {
    await expect(validate(agent())).resolves.toMatchObject({
      ok: true,
      agentVersion: "v1",
      queueName: "queue-worker",
      model: "model-a",
    });
  });

  it("keeps an explicitly requested supported model", async () => {
    await expect(
      validate(agent(), { model: "model-b" }),
    ).resolves.toMatchObject({ ok: true, model: "model-b" });
  });

  it("rejects an unsupported model and lists the supported ones", async () => {
    await expect(
      validate(agent(), { model: "model-z" }),
    ).resolves.toMatchObject({
      ok: false,
      status: 400,
      errorCode: "agent_model_unsupported",
      supportedModels: ["model-a", "model-b"],
    });
  });

  it("requires a model only when asked and no default exists", async () => {
    const document = agent({ defaultModel: undefined });

    // Optional model: succeed without inventing one.
    const optional = await validate(document);
    expect(optional).toMatchObject({ ok: true });
    expect(optional).not.toHaveProperty("model");

    await expect(
      validate(document, { requireModel: true }),
    ).resolves.toMatchObject({
      ok: false,
      status: 400,
      errorCode: "agent_model_required",
    });
  });

  it("rejects a required model when the agent declares none", async () => {
    await expect(
      validate(agent({ supportedModels: [] }), {
        requireModel: true,
        subjectPlural: "profiles",
      }),
    ).resolves.toMatchObject({
      ok: false,
      status: 400,
      errorCode: "agent_models_missing",
      error: expect.stringContaining("profiles cannot be created"),
    });
  });

  it("enforces requested capabilities only in strict mode", async () => {
    const requirements = { skills: true };

    await expect(
      validate(agent(), { requirements }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      validate(agent(), { requirements, strictCapabilities: true }),
    ).resolves.toMatchObject({
      ok: false,
      status: 400,
      errorCode: "agent_capability_unsupported",
      unsupportedCapabilities: ["supportsSkills"],
    });
  });
});

describe("requestedAgentCapabilities", () => {
  it("does not require capabilities for absent or empty values", () => {
    expect(
      requestedAgentCapabilities({
        reasoningEffort: "",
        mcpServers: [],
        skillRevisions: null,
        extensions: [],
      }),
    ).toEqual({
      reasoningEffort: false,
      mcpServers: false,
      skills: false,
      extensions: false,
      resources: false,
    });
  });

  it("maps every populated input to its requirement", () => {
    expect(
      requestedAgentCapabilities({
        reasoningEffort: "high",
        mcpServers: ["server"],
        skillRevisions: ["skill@1"],
        extensions: ["extension"],
        resources: [{}],
      }),
    ).toEqual({
      reasoningEffort: true,
      mcpServers: true,
      skills: true,
      extensions: true,
      resources: true,
    });
  });
});
