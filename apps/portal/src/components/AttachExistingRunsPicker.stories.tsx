// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent } from "storybook/test";
import { http, HttpResponse } from "msw";
import { getSelectedProjectId, setSelectedProjectIdHolder } from "@/lib/project-scope";
import type { Run } from "@/types";
import { AttachExistingRunsPicker, type AttachExistingRunsPickerProps } from "./AttachExistingRunsPicker";

const examples: Run[] = Array.from({ length: 28 }, (_, i) => {
  const id = `request-${i + 1}`;
  return { _id: id, id, createdAt: "2026-11-02T18:00:00Z", workerType: "copilot", model: "demo",
    profileId: "base", profileVersionId: "base@1", run: { _id: `attempt-${i}`, attemptNumber: 1, status: "queued" },
    scenario: { task: i === 27 ? "Find a later search match" : `Compare approach ${i + 1}`, criteria: [] } };
});

function ScopedPicker(props: AttachExistingRunsPickerProps) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const previous = getSelectedProjectId();
    setSelectedProjectIdHolder(props.projectId);
    setReady(true);
    return () => setSelectedProjectIdHolder(previous);
  }, [props.projectId]);
  return ready && <AttachExistingRunsPicker {...props} />;
}

const meta = {
  title: "Experiments/Attach existing runs", component: AttachExistingRunsPicker,
  tags: ["ai-generated", "needs-work"],
  args: { projectId: "demo-project", onAttach: fn(async () => {}), onCancel: fn() },
  render: args => <ScopedPicker {...args} />,
  parameters: { msw: { handlers: [http.get("*/api/v1/requests", ({ request }) => {
    const p = new URL(request.url).searchParams;
    const search = (p.get("search") ?? "").toLowerCase();
    const from = p.get("createdAfter");
    const to = p.get("createdBefore");
    const rows = examples.filter(run => p.get("projectId") === "demo-project" && p.get("experimentEligible") === "true"
      && (!from || Date.parse(run.createdAt) >= Date.parse(from))
      && (!to || Date.parse(run.createdAt) <= Date.parse(to))
      && (!p.has("status") || p.getAll("status").includes(run.run!.status))
      && !p.has("outcome") && (run.scenario!.task.toLowerCase().includes(search) || run.id.includes(search)));
    const limit = Number(p.get("limit")) || 25;
    const offset = Number(p.get("after") ?? p.get("before") ?? 0);
    return HttpResponse.json({ data: rows.slice(offset, offset + limit), limit, estimatedTotal: rows.length, cursors: {
      next: offset + limit < rows.length ? String(offset + limit) : null,
      prev: offset > 0 ? String(Math.max(0, offset - limit)) : null,
    } });
  })] } },
} satisfies Meta<typeof AttachExistingRunsPicker>;

export default meta;
type Story = StoryObj<typeof meta>;

export const SearchAcrossPages: Story = {
  play: async ({ canvas, args }) => {
    await userEvent.type(await canvas.findByPlaceholderText("Search runs…"), "later search match");
    await expect((await canvas.findAllByText("Find a later search match"))[0]).toBeInTheDocument();
    const select = canvas.queryByRole("checkbox", { name: "Select row" }) ?? canvas.getByRole("checkbox", { name: "Select item" });
    await userEvent.click(select);
    await userEvent.click(canvas.getByRole("button", { name: "Attach 1 run" }));
    await expect(args.onAttach).toHaveBeenCalledWith(["request-28"]);
  },
};
