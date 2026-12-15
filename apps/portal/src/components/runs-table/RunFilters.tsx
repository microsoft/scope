// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { ReactNode } from "react";
import {
  CheckboxFilterGroup, ClearFiltersLink, DateRangeFilter, FilterRail, FilterSection,
  type CheckboxFilterOption, type ListUrlState,
} from "@/components/list-layout";
import { selectedFilterValues } from "./run-filters";

const categories = {
  worker: "Worker", status: "Status", outcome: "Outcome", model: "Model",
  profile: "Profile", version: "Version", os: "OS", priority: "Priority",
} as const;
type Category = keyof typeof categories;

interface RunFiltersProps {
  /** Either router-owned params or a private in-memory snapshot. */
  values: URLSearchParams;
  onChange: ListUrlState["setFilters"];
  onClear: () => void;
  hasActiveFilters: boolean;
  /** Only supplied dimensions appear. Counts, if provided, come from the host's dataset. */
  options: Partial<Record<Category, readonly CheckboxFilterOption[]>>;
  refreshing?: boolean;
  sortablePageKey?: string;
  defaultSectionOrder?: string[];
  footer?: ReactNode;
  children?: ReactNode;
}

/** Controlled run filters; the host decides where state lives and which extra sections to offer. */
export function RunFilters({
  values, onChange, onClear, hasActiveFilters, options, refreshing,
  sortablePageKey, defaultSectionOrder, footer, children,
}: RunFiltersProps) {
  const sectionProps = (key: string) => sortablePageKey
    ? { sortableId: key, storageKey: `${sortablePageKey}-${key}` }
    : {};

  return <FilterRail search={values.get("search") ?? ""} searchPlaceholder="Search runs…"
    onSearchChange={value => onChange({ search: value || null })} refreshing={refreshing}
    sortablePageKey={sortablePageKey} defaultSectionOrder={defaultSectionOrder}
    footer={<><ClearFiltersLink onClick={onClear} disabled={!hasActiveFilters} />{footer}</>}>
    {children}
    <FilterSection title="Created" {...sectionProps("created")}>
      <DateRangeFilter from={values.get("dateFrom")} to={values.get("dateTo")}
        onChange={(from, to) => onChange({ dateFrom: from, dateTo: to })} />
    </FilterSection>
    {(Object.keys(categories) as Category[]).map(key => {
      const choices = options[key];
      if (!choices) return null;
      const selected = selectedFilterValues(values, key);
      return <FilterSection key={key} title={categories[key]} {...sectionProps(key)}
        defaultOpen={key === "worker" || key === "status" || key === "outcome"}>
        <CheckboxFilterGroup options={choices} selected={selected}
          onToggle={value => onChange({ [key]: selected.includes(value)
            ? selected.filter(current => current !== value) : [...selected, value] })} />
      </FilterSection>;
    })}
  </FilterRail>;
}
