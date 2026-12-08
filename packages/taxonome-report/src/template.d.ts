// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Build-generated trusted cells; only their supplied data and display adapters vary. */
export interface CompiledCell {
  id: string;
  inputs?: string[];
  outputs?: string[];
  body: (...values: unknown[]) => unknown;
}
export function define(register: (cell: CompiledCell) => void): void;
