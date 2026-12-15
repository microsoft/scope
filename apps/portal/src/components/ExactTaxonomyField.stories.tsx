// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Meta, StoryObj } from "@storybook/react-vite";
import { useEffect, useState } from "react";
import { expect, fn, userEvent } from "storybook/test";
import { http, HttpResponse } from "msw";
import { getSelectedProjectId, setSelectedProjectIdHolder } from "@/lib/project-scope";
import { taxonomyListFixtures } from "@/pages/TaxonomyList.stories";
import { ExactTaxonomyField } from "./ExactTaxonomyField";

const meta = {
  title: "Experiments/Taxonomy revision",
  component: ExactTaxonomyField,
  tags: ["ai-generated", "needs-work"],
  args: { value: "ax-taxonomy@r1", onChange: fn() },
  parameters: { msw: { handlers: [http.get("*/api/v1/taxonomies", () => HttpResponse.json(taxonomyListFixtures))] } },
  render: function Picker(args) {
    const [value, setValue] = useState(args.value);
    const [ready, setReady] = useState(false);
    useEffect(() => {
      const previous = getSelectedProjectId();
      setSelectedProjectIdHolder("demo-project");
      setReady(true);
      return () => setSelectedProjectIdHolder(previous);
    }, []);
    return ready ? <ExactTaxonomyField {...args} value={value} onChange={ref => { setValue(ref); args.onChange(ref); }} /> : <></>;
  },
} satisfies Meta<typeof ExactTaxonomyField>;
export default meta;

export const FilterAndSelect: StoryObj<typeof meta> = {
  play: async ({ canvas, args }) => {
    const input = await canvas.findByRole("combobox", { name: "Exact taxonomy revision" });
    await userEvent.click(input);
    await userEvent.type(input, "Team");
    await userEvent.click(await canvas.findByRole("option", { name: "Team taxonomy · team-taxonomy@r2" }));
    await expect(args.onChange).toHaveBeenCalledWith("team-taxonomy@r2");
    await expect(input).toHaveValue("Team taxonomy · team-taxonomy@r2");
  },
};
