// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { loadTaxonomyInteractiveReport } from "@/lib/taxonomy-interactive";
import { mountTaxonomeReport } from "taxonome-report";
import { TaxonomyInteractiveReport } from "./TaxonomyInteractiveReport";

vi.mock("@/lib/taxonomy-interactive", () => ({ loadTaxonomyInteractiveReport: vi.fn() }));
vi.mock("taxonome-report", () => ({ mountTaxonomeReport: vi.fn() }));
afterEach(() => { cleanup(); vi.clearAllMocks(); document.documentElement.classList.remove("dark"); });
const props = { projectId: "p", experimentId: "exp", executionId: "exec", taxonomyRevisionId: "pin",
  reference: { status: "done" as const, schemaVersion: "taxonome/interactive-report/v1" as const,
    generation: "g", memberCount: 1, contentIntegrity: { sizeBytes: 1, sha256: "a".repeat(64) } } };
const wrap = (element: React.ReactNode) => <MemoryRouter initialEntries={["/experiments/exp#finding=recorded"]}>{element}</MemoryRouter>;

it("mounts trusted data once and updates theme without resetting report state", async () => {
  const controller = { dispose: vi.fn(), navigateToFinding: vi.fn(), setTheme: vi.fn() };
  const report = { title: "Recorded data" };
  vi.mocked(loadTaxonomyInteractiveReport).mockResolvedValue(report as never);
  vi.mocked(mountTaxonomeReport).mockResolvedValue(controller);
  const { unmount } = render(wrap(<TaxonomyInteractiveReport {...props} />));
  await waitFor(() => expect(mountTaxonomeReport).toHaveBeenCalledTimes(1));
  expect(mountTaxonomeReport).toHaveBeenCalledWith(expect.any(HTMLElement),
    expect.objectContaining({ report, initialFinding: "recorded", signal: expect.any(AbortSignal) }));
  document.documentElement.classList.add("dark");
  await waitFor(() => expect(controller.setTheme).toHaveBeenCalledWith("dark"));
  expect(mountTaxonomeReport).toHaveBeenCalledTimes(1);
  unmount();
  expect(controller.dispose).toHaveBeenCalledTimes(1);
});

it("disposes delayed mounts after cancellation instead of reviving an obsolete report", async () => {
  const controller = { dispose: vi.fn(), navigateToFinding: vi.fn(), setTheme: vi.fn() };
  let resolve!: (value: typeof controller) => void;
  vi.mocked(loadTaxonomyInteractiveReport).mockResolvedValue({} as never);
  vi.mocked(mountTaxonomeReport).mockReturnValue(new Promise(done => { resolve = done; }));
  const { unmount } = render(wrap(<TaxonomyInteractiveReport {...props} />));
  await waitFor(() => expect(mountTaxonomeReport).toHaveBeenCalledTimes(1));
  const signal = vi.mocked(mountTaxonomeReport).mock.calls[0][1].signal!;
  unmount();
  expect(signal.aborted).toBe(true);
  resolve(controller);
  await waitFor(() => expect(controller.dispose).toHaveBeenCalledTimes(1));
});

it("leaves download recovery visible when authenticated loading fails", async () => {
  vi.mocked(loadTaxonomyInteractiveReport).mockRejectedValue(new Error("Access denied"));
  render(wrap(<TaxonomyInteractiveReport {...props} />));
  expect((await screen.findByRole("alert")).textContent).toContain("JSON and Markdown downloads remain available");
  expect(mountTaxonomeReport).not.toHaveBeenCalled();
});
