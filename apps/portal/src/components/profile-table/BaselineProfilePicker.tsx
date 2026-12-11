// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { getSelectedProjectId } from "@/lib/project-scope";
import { profileRevisionLabel, type ProfilePickerSource, type RepresentedProfileRevision } from "@/lib/represented-profile-revisions";
import { useDebounce } from "@/hooks/useDebounce";
import { Pagination } from "@/components/list-layout";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { inProfileDateRange, profileColumns, ProfileFilterControls, type ProfileFilters } from "./ProfileTableFields";

const fields = profileColumns<RepresentedProfileRevision>(row => ({
  ...row, note: [
    row.nameSource === "profile" && "Current name; revision name not recorded",
    (!row.name || row.version === undefined) && row.profileVersionId,
  ].filter(Boolean).join(" · "),
}), { version: "Revision", created: "Revision created (UTC)" });
const columns = [fields.name, fields.version, fields.created];
const emptyFilters = { search: "", createdFrom: "", createdTo: "" };

/** Search a server-side membership projection, or the exact designated base before native creation. */
export function BaselineProfilePicker({ source, value, onSelect }: {
  source: ProfilePickerSource;
  value?: string;
  onSelect: (row: RepresentedProfileRevision) => void;
}) {
  const radioGroup = useId();
  const [filters, setFilters] = useState<ProfileFilters>(emptyFilters);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(10);
  const [picked, setPicked] = useState<RepresentedProfileRevision>();
  const search = useDebounce(filters.search.trim(), 250);
  const searching = source.kind !== "composition" && search !== filters.search.trim();
  const query = { search, createdFrom: filters.createdFrom, createdTo: filters.createdTo, offset: (page - 1) * limit, limit };
  const invalidRange = Boolean(filters.createdFrom && filters.createdTo && filters.createdFrom > filters.createdTo);
  const remote = useQuery({
    queryKey: ["represented-profile-revisions", getSelectedProjectId(), source, query],
    enabled: source.kind !== "composition" && !invalidRange && !searching,
    queryFn: () => {
      if (source.kind === "composition") throw new Error("Composition options are local");
      return api.listRepresentedProfileRevisions(source, query);
    },
    staleTime: 30_000,
  });
  const localRows = source.kind === "composition" ? [source.base].filter(row =>
    (!filters.search.trim() || row.name?.toLowerCase().includes(filters.search.trim().toLowerCase()))
    && inProfileDateRange(row.createdAt, query.createdFrom, query.createdTo)) : undefined;
  const rows = searching ? [] : localRows?.slice(query.offset, query.offset + limit) ?? remote.data?.data ?? [];
  const total = localRows?.length ?? remote.data?.total ?? 0;
  const selected = [picked, remote.data?.baseline, ...rows].find(row => row && row.profileVersionId === value);
  const loading = searching || (source.kind !== "composition" && remote.isLoading);
  const error = invalidRange ? "The end date must be on or after the start date." : remote.error?.message;

  function choose(row: RepresentedProfileRevision) {
    setPicked(row);
    onSelect(row);
  }

  return <section aria-label="Baseline profile version" className="space-y-2">
    <ProfileFilterControls filters={filters} dateLabel="Revision created" onChange={(key, next) => {
      setFilters(current => ({ ...current, [key]: next }));
      setPage(1);
    }} />
    {error ? <p role="alert" className="text-destructive">{error}</p> : <>
      <Table aria-label="Represented profile revisions">
        <TableHeader><TableRow><TableHead><span className="sr-only">Select</span></TableHead>
          {columns.map(column => <TableHead key={column.id}>{column.header}</TableHead>)}</TableRow></TableHeader>
        <TableBody>{rows.map(row =>
          <TableRow key={row.profileVersionId} data-state={value === row.profileVersionId ? "selected" : undefined}
            className="cursor-pointer" title={row.profileVersionId} onClick={() => choose(row)}>
            <TableCell><input type="radio" name={radioGroup} aria-label={profileRevisionLabel(row)}
              checked={value === row.profileVersionId} onClick={event => event.stopPropagation()} onChange={() => choose(row)} /></TableCell>
            {columns.map(column => <TableCell key={column.id}>{column.cell(row)}</TableCell>)}
          </TableRow>)}
          {!rows.length && <TableRow><TableCell colSpan={4}>
            {loading ? "Loading profile revisions…" : "No represented profile revisions match."}
          </TableCell></TableRow>}
        </TableBody>
      </Table>
      <Pagination page={page} total={total} pageSize={limit} itemLabel="profile revisions" onPageChange={setPage}
        onPageSizeChange={size => { setLimit(size); setPage(1); }} />
    </>}
    <p aria-live="polite" className="text-sm">Selected baseline: {selected ? profileRevisionLabel(selected)
      : value && loading ? "Loading…" : value ? `Version ${value} (details unavailable)` : "None"}
      {selected?.nameSource === "profile" && <span className="ml-1 text-xs text-muted-foreground">(current profile name)</span>}</p>
  </section>;
}
