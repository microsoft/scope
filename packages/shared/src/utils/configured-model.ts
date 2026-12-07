// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Configuration failures must not be mistaken for an unsuccessful evaluation. */
export class ConfiguredModelError extends Error {}

/** Check the active credential's SDK catalog before opening a paid session. */
export async function requireConfiguredModel(client: {
  start(): Promise<void>;
  listModels(): Promise<readonly { id: string }[]>;
}, model: string): Promise<void> {
  // Only an explicit override delegates selection to the provider.
  if (model === "auto") return;
  let catalog: readonly { id: string }[];
  try {
    await client.start();
    catalog = await client.listModels();
  } catch (cause) {
    throw new ConfiguredModelError(`Cannot verify configured Copilot model '${model}': ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
  if (!catalog.some(entry => entry.id === model)) {
    throw new ConfiguredModelError(`Configured Copilot model '${model}' is unavailable to this credential`);
  }
}
