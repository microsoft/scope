// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { fileURLToPath } from "node:url";

/** Resolve the CLI from the consumer's dependencies, not PATH or the SDK's alternative bundle. */
export function copilotCliConnection(resolve: (specifier: string) => string) {
  // The headless index.js entry runs the app in the owned process (not a launcher child).
  const path = process.env.COPILOT_CLI_PATH ||
    fileURLToPath(new URL("../index.js", resolve("@github/copilot/sdk")));
  return { kind: "stdio" as const, path };
}

/** An owned runtime's exit is uncertain; never retry the operation or publish its result. */
export class CopilotRuntimeExitError extends Error {}

/** Run one operation, then force-stop while the SDK still owns the child handle. */
export async function withCopilotRuntime<T>(
  client: { forceStop(): Promise<void> },
  operation: () => Promise<T>,
): Promise<T> {
  const errors: unknown[] = [];
  try {
    return await operation();
  } catch (error) {
    errors.push(error);
    throw error;
  } finally {
    try {
      await client.forceStop();
    } catch (error) {
      errors.push(error);
      throw new CopilotRuntimeExitError(
        `Could not confirm Copilot runtime exit: ${errors.map(String).join("; ")}`,
        { cause: errors.length === 1 ? error : new AggregateError(errors) },
      );
    }
  }
}
