// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useState, type ComponentProps } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent } from "storybook/test";
import { http, HttpResponse } from "msw";
import type { ProfileVersionDocument, ProfileWithVersion } from "@/types";
import { ExperimentProfilesField } from "./ExperimentProfilesField";

const profiles: ProfileWithVersion[] = ["Cedar", "Maple"].map(name => ({
  _id: name.toLowerCase(), name, latestVersion: 2, createdAt: "2026-03-01",
  version: { _id: `${name}-head`, profileId: name.toLowerCase(), version: 2, workerType: "coder-acp-copilot",
    model: "Example model", createdAt: "2026-03-05" },
}));

/** Leave the chooser interactive after play, just as on the submission form. */
function ControlledField(props: ComponentProps<typeof ExperimentProfilesField>) {
  const [selected, setSelected] = useState(props.selected);
  const [baseline, setBaseline] = useState<string>();
  const change = (rows: ProfileVersionDocument[]) => {
    setSelected(rows);
    if (!rows.some(row => row._id === baseline)) setBaseline(undefined);
  };
  return <ExperimentProfilesField {...props} selected={selected} onChange={change}
    baseline={props.baseline && { value: baseline, onChange: setBaseline }} />;
}

const meta = {
  title: "Experiments/Run profiles",
  component: ExperimentProfilesField,
  tags: ["ai-generated", "needs-work"],
  render: args => <ControlledField {...args} />,
  args: { profiles, selected: [], isAvailable: () => true, onChange: fn(), onNewProfile: fn() },
  parameters: { msw: { handlers: [
    http.get("*/api/v1/profiles/:id/versions", ({ params }) => {
      const profile = profiles.find(row => row._id === params.id);
      return HttpResponse.json(profile ? [profile.version, { ...profile.version, _id: `${profile._id}-older`, version: 1 }] : []);
    }),
  ] } },
} satisfies Meta<typeof ExperimentProfilesField>;

export default meta;
type Story = StoryObj<typeof meta>;

export const CreateRunsWithPeers: Story = {
  play: async ({ canvas }) => {
    for (const [name, revision] of [["Cedar", 2], ["Maple", 1]] as const) {
      await userEvent.type(canvas.getByRole("textbox", { name: "Profiles" }), name);
      await userEvent.click(await canvas.findByText(name, { selector: "li p" }));
      await userEvent.click(await canvas.findByRole("button", { name: `Add ${name} · revision ${revision}` }));
    }
    await expect(canvas.getByRole("list", { name: "Selected profile revisions" })).toHaveTextContent("Maple · revision 1");
    await expect(canvas.queryByRole("button", { name: "Baseline profile version" })).not.toBeInTheDocument();
  },
};

export const NewExperimentWithExplicitBaseline: Story = {
  args: { selected: profiles.map(row => row.version), baseline: { onChange: fn() } },
  play: async ({ canvas }) => {
    const chooser = canvas.getByRole("button", { name: "Baseline profile version" });
    await expect(chooser).toHaveTextContent("No baseline");
    await userEvent.click(chooser);
    await userEvent.click(await screen.findByRole("radio", { name: "Maple · revision 2" }));
    await expect(chooser).toHaveTextContent("Maple · revision 2");
  },
};
