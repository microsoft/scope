// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

export class SdkPhaseInterrupted extends Error {}

/** Bound a non-cancellable SDK operation; an abandoned result never reaches its caller. */
export function sdkPhase<T>(
  name: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
  disposeLate?: (value: T) => Promise<void>,
  timeoutMs = 30_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let abandoned = false;
    const timer = setTimeout(() => interrupt(`timed out after ${timeoutMs}ms`), timeoutMs);
    const onAbort = () => interrupt("cancelled");
    const detach = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    function interrupt(reason: string) {
      abandoned = true;
      detach();
      reject(new SdkPhaseInterrupted(`Copilot SDK ${name} ${reason}`));
    }

    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    void (async () => {
      try {
        const value = await operation();
        if (!abandoned) resolve(value);
        else if (disposeLate) {
          // The caller already received the interruption. Never log SDK errors containing caller data.
          await disposeLate(value).catch(() => console.warn(`Copilot SDK ${name}: late cleanup failed`));
        }
      } catch (error) {
        if (!abandoned) reject(error);
      } finally {
        detach();
      }
    })();
  });
}
