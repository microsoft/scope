// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useState, useEffect, type ComponentProps } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent } from "storybook/test";
import { http, HttpResponse } from "msw";
import { BaselineProfilePicker } from "./BaselineProfilePicker";
import type { RepresentedProfileRevision } from "@/lib/represented-profile-revisions";
import { getSelectedProjectId, setSelectedProjectIdHolder } from "@/lib/project-scope";

const old = { profileId: "recorded", profileVersionId: "original-selector", name: "Recorded A", version: 1, createdAt: "2025-01-03T23:59:59Z" };
const examples: RepresentedProfileRevision[] = [
  ...Array.from({ length: 10 }, (_, i) => ({ ...old, profileVersionId: `early-${i}`, name: `Earlier profile ${i}` })),
  old, { ...old, profileVersionId: "recorded@2", version: 2, createdAt: "2026-03-10T00:00:00Z" },
  { profileId: "retired", profileVersionId: "legacy-selector" },
];

function ControlledPicker(props: ComponentProps<typeof BaselineProfilePicker>) {
  const [value, setValue] = useState(props.value);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const previous = getSelectedProjectId();
    setSelectedProjectIdHolder("demo-project");
    setReady(true);
    return () => setSelectedProjectIdHolder(previous);
  }, []);
  return ready && <BaselineProfilePicker {...props} value={value} onSelect={row => { setValue(row.profileVersionId); props.onSelect(row); }} />;
}

const meta = {
  title: "Experiments/Baseline profile picker",
  component: BaselineProfilePicker,
  tags: ["ai-generated", "needs-work"],
  render: args => <ControlledPicker {...args} />,
  args: { source: { kind: "experiment", projectId: "demo-project", id: "demo", revision: "published" }, onSelect: fn() },
  parameters: { msw: { handlers: [http.get("*/api/v1/experiments/demo/represented-profile-revisions", ({ request }) => {
    const params = new URL(request.url).searchParams;
    if (params.get("projectId") !== "demo-project" || params.get("expectedExperimentRevisionId") !== "published") {
      return HttpResponse.json({ error: "Wrong Experiment revision or project" }, { status: 409 });
    }
    const search = params.get("search")?.toLowerCase();
    const from = params.get("createdFrom");
    const to = params.get("createdTo");
    const filtered = examples.filter(row => {
      const day = row.createdAt?.slice(0, 10);
      return (!search || row.name?.toLowerCase().includes(search)) && (!from || (day && day >= from)) && (!to || (day && day <= to));
    });
    const offset = Number(params.get("offset"));
    return HttpResponse.json({ data: filtered.slice(offset, offset + Number(params.get("limit"))), total: filtered.length });
  })] } },
} satisfies Meta<typeof BaselineProfilePicker>;

export default meta;
type Story = StoryObj<typeof meta>;

export const HistoricalRevision: Story = {
  play: async ({ canvas, args }) => {
    await canvas.findByRole("radio", { name: "Earlier profile 0 · revision 1" });
    await userEvent.click(canvas.getByRole("button", { name: "Next page" }));
    await expect(await canvas.findByRole("radio", { name: "Unknown profile · revision unknown (legacy-selector)" })).toBeVisible();
    await userEvent.type(canvas.getByRole("searchbox", { name: "Search profiles" }), "Recorded");
    const saved = await canvas.findByRole("radio", { name: "Recorded A · revision 1" });
    await userEvent.click(saved);
    await expect(canvas.getByText("Selected baseline: Recorded A · revision 1")).toBeVisible();
    await expect(args.onSelect).toHaveBeenCalledWith(old);
  },
};
