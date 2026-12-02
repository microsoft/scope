// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { parseTestResult } from "./run-test-worker.js";
import { TEST_RESULT_MARKER } from "./types.js";

/** Match the byte lengths and stream IDs of a non-TTY Docker logs response. */
function frame(streamId: 1 | 2, data: Buffer | string): Buffer {
  const payload = Buffer.from(data);
  const header = Buffer.alloc(8);
  header[0] = streamId;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

describe("parseTestResult", () => {
  it("reassembles a 16 KiB stdout split with a newline in the next frame's length", () => {
    const boundary = 16 * 1024;
    const result = { prompts: [{ success: true, response: "" }], lastStep: "Agent completed" };
    const record = () => Buffer.from(TEST_RESULT_MARKER + JSON.stringify(result) + "\n");
    // Same frame lengths as the CI failure (0x4000 and 0x0a27). Place a
    // four-byte character across the cut to rule out per-frame UTF-8 decoding.
    const responseStart = record().indexOf('"response":"') + '"response":"'.length;
    result.prompts[0].response = "a".repeat(boundary - responseStart - 1) + "\u{1F41F}";
    result.prompts[0].response += "b".repeat(boundary + 0x0a27 - record().length);
    const payload = record();
    const logs = Buffer.concat([
      frame(1, payload.subarray(0, boundary)),
      frame(2, 'TEST_RESULT:{"prompts":[]}\n'),
      frame(1, payload.subarray(boundary)),
    ]);

    expect(parseTestResult(logs)).toEqual(result);
  });

  it("rejects a missing stdout result rather than parsing a stderr marker or echoing logs", () => {
    expect(() => parseTestResult(frame(2, 'TEST_RESULT:{"prompts":[]}\n')))
      .toThrow(/^No TEST_RESULT found in container stdout$/);
  });

  it("rejects a truncated frame rather than treating partial output as complete", () => {
    const complete = frame(1, 'TEST_RESULT:{"prompts":[]}\n');
    expect(() => parseTestResult(complete.subarray(0, -1))).toThrow("Incomplete Docker log payload");
  });
});
