// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** The narrow Observable Runtime API used by this browser host. */
declare module "@observablehq/runtime" {
  export interface Module {
    define(name: string, inputs: string[], body: (...values: unknown[]) => unknown): void;
    variable(observer: {
      fulfilled: (value: unknown) => void;
      rejected: (error: unknown) => void;
    }): {
      define(name: string, inputs: string[], body: (...values: unknown[]) => unknown): void;
    };
  }
  export class Runtime {
    module(): Module;
    dispose(): void;
  }
}
