// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { DataTableColumn, ListUrlState } from "@/components/list-layout";
import { RunIdCell, RunModelCell, RunStatusCell, RunsTable, runTableItemFromRun, type RunTableItem } from "@/components/runs-table";
import { RunFilters } from "@/components/runs-table/RunFilters";
import { runFilterQuery } from "@/components/runs-table/run-filters";
import { Button } from "@/components/ui/button";
import { useDebounce } from "@/hooks/useDebounce";
import { api } from "@/lib/api";
import { formatDate } from "@/lib/utils";
import { OUTCOME_LIST, STATUS_LIST, type Run } from "@/types";

const pageSize = 25;
const filterOptions = {
  status: STATUS_LIST.map(value => ({ value, label: value })),
  outcome: OUTCOME_LIST.map(value => ({ value, label: value })),
};
type CandidateRow = RunTableItem & Pick<Run, "createdAt" | "profileVersionId">;
const columns: DataTableColumn<CandidateRow>[] = [
  { id: "request", header: "Run", cell: item => <RunIdCell item={item} /> },
  { id: "task", header: "Task", cell: item => <span className="line-clamp-2" title={item.task}>{item.task ?? "—"}</span> },
  { id: "model", header: "Model", cell: item => <RunModelCell item={item} /> },
  { id: "status", header: "Status", cell: item => <RunStatusCell item={item} /> },
  { id: "profile", header: "Profile version", cell: item => (
    <span className="block max-w-32 truncate font-mono text-xs" title={item.profileVersionId}>{item.profileVersionId}</span>
  ) },
  { id: "created", header: "Created", cell: item => formatDate(item.createdAt) },
];

export interface AttachExistingRunsPickerProps {
  projectId: string;
  /** One explicit membership operation addressing the already chosen Experiment revision. */
  onAttach: (requestIds: string[]) => Promise<void>;
  onCancel: () => void;
}

/** Unmounting discards this dialog's filters, cursors and selection; only Attach writes membership. */
export function AttachExistingRunsPicker({ projectId, onAttach, onCancel }: AttachExistingRunsPickerProps) {
  const [values, setValues] = useState(() => new URLSearchParams());
  const [pageCursors, setPageCursors] = useState<string[]>([]);
  const [selected, setSelected] = useState(() => new Set<string>());
  const search = values.get("search") ?? "";
  const debouncedSearch = useDebounce(search, 300);
  const searching = search !== debouncedSearch;
  const filters = runFilterQuery(values, debouncedSearch);
  const after = pageCursors[pageCursors.length - 1];
  const candidates = useQuery({
    queryKey: ["experiment-attach-candidates", projectId, filters, after],
    queryFn: () => api.listRuns({ ...filters, experimentEligible: true, limit: pageSize, after }),
    enabled: !searching,
  });
  const attach = useMutation({ mutationFn: (ids: string[]) => onAttach(ids), retry: false });

  // Restart paging on any filter change, without clearing choices made on other pages.
  const changeFilters: ListUrlState["setFilters"] = updates => {
    setPageCursors([]);
    setValues(previous => {
      const next = new URLSearchParams(previous);
      for (const [key, value] of Object.entries(updates)) {
        const encoded = Array.isArray(value) ? value.join(",") : value;
        if (encoded) next.set(key, encoded);
        else next.delete(key);
      }
      return next;
    });
  };

  // Select-all affects the visible page only, leaving selections in other result sets untouched.
  const toggle = (requestIds: string[]) => setSelected(previous => {
    const next = new Set(previous);
    const remove = requestIds.every(id => previous.has(id));
    for (const id of requestIds) {
      if (remove) next.delete(id);
      else next.add(id);
    }
    return next;
  });

  const data = searching ? undefined : candidates.data;
  const nextCursor = data?.cursors.next;
  const rows = (data?.data ?? []).map(run => ({
    ...runTableItemFromRun(run), createdAt: run.createdAt, profileVersionId: run.profileVersionId,
  }));
  const error = attach.error ?? candidates.error;
  return <div className="space-y-3">
    <p className="text-sm text-muted-foreground">Select standalone runs with a recorded profile revision. Your selection is kept across pages and filters.</p>
    <div className="grid items-start gap-3 md:grid-cols-[minmax(0,1fr)_13rem]">
      <div className="min-w-0">
        <RunsTable
          items={rows}
          columns={columns}
          getRowId={item => item.requestId}
          selection={{
            selectedIds: selected,
            onToggle: (_id, item) => toggle([item.requestId]),
            onToggleAll: (_ids, items) => toggle(items.map(item => item.requestId)),
          }}
          loading={searching || candidates.isLoading}
          loadingRows={5}
          density="compact"
          emptyState={candidates.isError ? "Unable to load runs." : "No eligible standalone runs match these filters."}
        />
        <nav aria-label="Eligible runs pages" className="mt-2 flex items-center justify-between gap-2 text-sm">
          <Button size="sm" variant="outline" disabled={!pageCursors.length}
            onClick={() => setPageCursors(previous => previous.slice(0, -1))}>Previous page</Button>
          <span>Page {pageCursors.length + 1}{data?.estimatedTotal !== undefined && ` · ${data.estimatedTotal} eligible`}</span>
          <Button size="sm" variant="outline" disabled={!nextCursor}
            onClick={() => { if (nextCursor) setPageCursors(previous => [...previous, nextCursor]); }}>Next page</Button>
        </nav>
      </div>
      <div className="order-first max-h-60 overflow-y-auto rounded border md:order-last md:max-h-[52vh]">
        <RunFilters values={values} options={filterOptions} onChange={changeFilters}
          refreshing={candidates.isFetching} hasActiveFilters={values.size > 0}
          onClear={() => { setValues(new URLSearchParams()); setPageCursors([]); }} />
      </div>
    </div>
    {error && <p role="alert" className="text-destructive">{error.message}</p>}
    <div className="sticky bottom-0 flex justify-end gap-2 border-t bg-background py-2">
      <Button variant="outline" disabled={attach.isPending} onClick={onCancel}>Cancel</Button>
      <Button disabled={!selected.size || attach.isPending} onClick={() => attach.mutate([...selected])}>
        Attach {selected.size} {selected.size === 1 ? "run" : "runs"}
      </Button>
    </div>
  </div>;
}
