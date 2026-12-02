// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Host-side runner: starts the in-container test harness and parses its result.
 */
import type Docker from "dockerode";
import { TEST_RESULT_MARKER, type TestResult } from "./types.js";

/** Read stdout from Docker's non-TTY logs response before decoding the harness's JSON line. */
export function parseTestResult(logs: Buffer): TestResult {
  const stdout: Buffer[] = [];
  for (let offset = 0; offset < logs.length;) {
    // Each frame starts with stream ID, three reserved bytes and uint32be payload length.
    // The length can contain printable bytes or a newline. Neither is payload.
    if (logs.length - offset < 8) throw new Error(`Incomplete Docker log header at byte ${offset}`);
    const streamId = logs[offset];
    if ((streamId !== 1 && streamId !== 2) || logs.readUIntBE(offset + 1, 3) !== 0) {
      throw new Error(`Invalid Docker log header at byte ${offset}`);
    }
    const start = offset + 8;
    const end = start + logs.readUInt32BE(offset + 4);
    if (end > logs.length) throw new Error(`Incomplete Docker log payload at byte ${offset}`);
    if (streamId === 1) stdout.push(logs.subarray(start, end));
    offset = end;
  }

  // Even a UTF-8 code point can straddle frames. Decode once, then look for the
  // record written by the harness, not a quoted marker in another log message.
  const line = Buffer.concat(stdout).toString("utf8").split("\n").find(text => text.startsWith(TEST_RESULT_MARKER));
  if (!line) throw new Error("No TEST_RESULT found in container stdout");
  return JSON.parse(line.slice(TEST_RESULT_MARKER.length)) as TestResult;
}

export interface RunTestWorkerOptions {
  /** Docker image tag to run. */
  image: string;
  /** Working directory inside the container (the worker's package dir). */
  workingDir: string;
  /** Env vars in KEY=value form. */
  env: string[];
  /** Command to run. Defaults to the worker's src/test-worker.ts harness. */
  cmd?: string[];
}

/**
 * Run the test harness inside the Docker image and return the parsed result.
 */
export async function runTestWorker(
  docker: Docker,
  opts: RunTestWorkerOptions,
): Promise<{ result: TestResult; exitCode: number }> {
  const container = await docker.createContainer({
    Image: opts.image,
    Cmd: opts.cmd ?? ["npx", "tsx", "src/test-worker.ts"],
    Env: opts.env,
    Tty: false,
    WorkingDir: opts.workingDir,
    HostConfig: {},
  });

  // Attach to stream container output in real-time
  const stream = await container.attach({
    stream: true,
    stdout: true,
    stderr: true,
  });

  docker.modem.demuxStream(stream, process.stderr, process.stderr);

  await container.start();
  const { StatusCode } = await container.wait();

  // Grab full logs for parsing TEST_RESULT
  const logBuffer = await container.logs({ stdout: true, stderr: true });
  await container.remove().catch(() => {});

  return { result: parseTestResult(logBuffer), exitCode: StatusCode };
}
