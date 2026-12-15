// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { composeStories } from "@storybook/react-vite";
import { cleanup, render, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, it } from "vitest";
import * as stories from "./ExperimentProfilesField.stories";

const server = setupServer(...stories.default.parameters.msw.handlers,
  http.get("*/api/v1/agents", () => HttpResponse.json([])));
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(cleanup);
afterAll(() => server.close());

// Play the public selectors against the real picker, version lookup, and portalled baseline dialog.
it.each(Object.entries(composeStories(stories)))("plays %s", async (_name, Story) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(<QueryClientProvider client={client}><Story /></QueryClientProvider>);
  await Story.play?.({ canvas: within(container), canvasElement: container });
});
