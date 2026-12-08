// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Trusted host services, kept separate from artifact data. */
export interface ReportEnvironment {
  embedded: true;
  signal: AbortSignal;
  initialFinding?: string;
  onFindingChange?: (id: string) => void;
  subscribeFinding: (listener: (id: string) => void) => () => void;
  subscribeTheme: (listener: () => void) => () => void;
}
export function configureReportSurface(surface: HTMLElement, environment: ReportEnvironment): void;
