// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useId } from "react";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { DataTableColumn } from "@/components/list-layout";

type Fields = {
  name?: string; version?: number; createdAt?: string;
  /** Explanatory text for a missing historical name or revision. */
  note?: string;
};

/** Common cells, with host-selected labels and accessors for root vs revision timestamps. */
export function profileColumns<T>(read: (row: T) => Fields, labels: { version: string; created: string; versionPrefix?: string }) {
  const columns: Record<"name" | "version" | "created", DataTableColumn<T>> = {
    name: { id: "name", header: "Name", sortable: true, cell: row => {
      const { name, note } = read(row);
      return <><span className="font-medium">{name ?? "Unknown profile"}</span>
        {note && <span className="block break-all text-xs text-muted-foreground">{note}</span>}</>;
    } },
    version: { id: "version", header: labels.version, width: "90px", cell: row => {
      const version = read(row).version;
      return version === undefined ? "Unknown" : <Badge variant="secondary">{labels.versionPrefix}{version}</Badge>;
    } },
    created: { id: "created", header: labels.created, sortable: true, width: "170px", cell: row => {
      const date = read(row).createdAt;
      const iso = date && utcTimestamp(date);
      return iso ? <time className="text-xs text-muted-foreground" dateTime={iso}>{iso.slice(0, 19).replace("T", " ")}</time> : "Unknown";
    } },
  };
  return columns;
}

/** Use the same calendar days for the filter and the displayed date, including near midnight. */
function utcTimestamp(date: string) {
  const millis = Date.parse(date);
  return Number.isFinite(millis) ? new Date(millis).toISOString() : undefined;
}

export function inProfileDateRange(date: string | undefined, from: string, to: string) {
  const day = date && utcTimestamp(date)?.slice(0, 10);
  return (!from || Boolean(day && from <= day)) && (!to || Boolean(day && day <= to));
}

export interface ProfileFilters {
  search: string;
  createdFrom: string;
  createdTo: string;
}

/** Controlled filters: the list owns URL state, the picker owns dialog-local state. */
export function ProfileFilterControls({ filters, onChange, dateLabel }: {
  filters: ProfileFilters;
  onChange: (field: keyof ProfileFilters, value: string) => void;
  dateLabel: string;
}) {
  const id = useId();
  return <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-3 p-3">
    <div className="space-y-1">
      <Label htmlFor={`${id}-search`}>Search profiles</Label>
      <Input id={`${id}-search`} type="search" placeholder="Search profiles…" value={filters.search}
        onChange={event => onChange("search", event.target.value)} />
    </div>
    {(["createdFrom", "createdTo"] as const).map(key =>
      <div key={key} className="space-y-1">
        <Label htmlFor={`${id}-${key}`}>{dateLabel} {key === "createdFrom" ? "from" : "to"} (UTC)</Label>
        <Input id={`${id}-${key}`} type="date" value={filters[key]}
          min={key === "createdTo" ? filters.createdFrom || undefined : undefined}
          max={key === "createdFrom" ? filters.createdTo || undefined : undefined}
          onChange={event => onChange(key, event.target.value)} />
      </div>)}
  </div>;
}
