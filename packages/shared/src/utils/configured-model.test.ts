// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it, vi } from "vitest";
import { ConfiguredModelError, requireConfiguredModel } from "./configured-model.js";

describe("configured Copilot model", () => {
  it("refuses an unavailable pin rather than using another catalog entry", async () => {
    const client = { start: vi.fn(), listModels: vi.fn(async () => [{ id: "other" }]) };
    await expect(requireConfiguredModel(client, "pinned")).rejects.toThrow("model 'pinned' is unavailable");
    await expect(requireConfiguredModel(client, "other")).resolves.toBeUndefined();
  });

  it("fails closed on catalog errors; only an explicit auto override skips discovery", async () => {
    const client = { start: vi.fn(), listModels: vi.fn().mockRejectedValue(new Error("offline")) };
    await expect(requireConfiguredModel(client, "auto")).resolves.toBeUndefined();
    expect(client.start).not.toHaveBeenCalled();
    await expect(requireConfiguredModel(client, "pinned")).rejects.toBeInstanceOf(ConfiguredModelError);
  });
});
