// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  ssr: {
    resolve: {
      conditions: ["source"],
    },
  },
  test: {
    include: [
      "packages/*/src/**/*.integration.test.ts",
      "apps/*/src/**/*.integration.test.ts",
      "apps/scheduler/test/**/*.integration.test.ts",
      "apps/workers/*/src/**/*.integration.test.ts",
      "apps/model-scanners/*/src/**/*.integration.test.ts",
    ],
    // Keep the paid smoke out of ordinary integration runs. Explicitly
    // selecting it without opting in must report no tests, not a green skip.
    exclude: [
      ...configDefaults.exclude,
      ...(process.env.RUN_PORTAL_AI_COPILOT_INTEGRATION === "1"
        ? []
        : ["**/portal-ai-copilot.integration.test.ts"]),
    ],
    environment: "node",
    globals: false,
    testTimeout: 300_000, // 5 min — integration tests involve Docker builds
    hookTimeout: 600_000, // 10 min — beforeAll builds Docker images
    reporters: [
      "github-actions",
      "default",
      [
        "@d2t/vitest-ctrf-json-reporter",
        {
          outputFile: "scope-mt-integration-ctrf-report.json",
          outputDir: "./ctrf",
        },
      ],
    ],
  },
});
