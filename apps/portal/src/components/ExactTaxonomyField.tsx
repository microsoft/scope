// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";
import { getSelectedProjectId } from "@/lib/project-scope";

/** Search is transient: only an explicit option selection changes the parent's draft pin. */
export function ExactTaxonomyField({ value, onChange, optional = false, label = "Exact taxonomy revision" }: {
  value: string; onChange: (ref: string) => void; optional?: boolean; label?: string;
}) {
  const id = useId();
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const roots = useQuery({ queryKey: ["taxonomies", getSelectedProjectId()], queryFn: api.listTaxonomies });
  const heads = (roots.data ?? []).filter(root => root.latestRevisionId).map(root => ({
    ref: `${root.id}@r${root.latestRevision}`, label: `${root.name} · ${root.id}@r${root.latestRevision}`,
  }));
  const text = query?.trim() ?? "";
  const options = heads.filter(head => head.label.toLowerCase().includes(text.toLowerCase()));
  // A published historical ref need not be the current catalog head. The API validates it on save.
  if (/^[^@\s]+@r[1-9]\d*$/.test(text) && !heads.some(head => head.ref === text)) {
    options.push({ ref: text, label: `Use exact revision ${text}` });
  }
  if (optional && !text) options.unshift({ ref: "", label: "No Taxonome evaluation" });
  const open = query !== null;
  const index = Math.min(active, options.length - 1);
  const select = (ref: string) => { onChange(ref); setQuery(null); };
  const search = (next: string) => { setQuery(next); setActive(0); };

  return <div className="space-y-2">
    <Label htmlFor={id}>{label}</Label>
    <Input id={id} role="combobox" aria-autocomplete="list" aria-expanded={open}
      aria-controls={`${id}-choices`} aria-activedescendant={open && index >= 0 ? `${id}-choice-${index}` : undefined}
      placeholder={optional && !open ? "No Taxonome evaluation" : "Search by name or exact revision"}
      value={query ?? heads.find(head => head.ref === value)?.label ?? value}
      onFocus={() => search("")} onClick={() => { if (!open) search(""); }}
      onChange={event => search(event.target.value)} onBlur={() => setQuery(null)}
      onKeyDown={event => {
        if (event.key === "Escape" && open) { event.stopPropagation(); event.preventDefault(); setQuery(null); }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          if (!open) search("");
          else setActive(Math.max(0, Math.min(options.length - 1, index + (event.key === "ArrowDown" ? 1 : -1))));
        }
        if (event.key === "Enter" && open) {
          event.preventDefault();
          if (options[index]) select(options[index].ref);
        }
      }} />
    {open && <div className="rounded-md border bg-popover text-popover-foreground shadow-sm">
      <ul role="listbox" aria-label="Taxonomy revisions" id={`${id}-choices`} className="max-h-56 overflow-y-auto p-1">
        {options.map((option, i) => <li key={option.ref} role="option" aria-selected={value === option.ref}
          id={`${id}-choice-${i}`} className={`cursor-pointer rounded-sm px-2 py-1.5 text-sm ${index === i ? "bg-accent text-accent-foreground" : ""}`}
          onMouseEnter={() => setActive(i)} onMouseDown={event => event.preventDefault()} onClick={() => select(option.ref)}>
          {option.label}
        </li>)}
      </ul>
      {options.length === 0 && <p role="status" className="p-2 text-sm text-muted-foreground">
        {roots.isLoading ? "Loading taxonomies…" : "No matching taxonomies"}
      </p>}
    </div>}
    {roots.isError && <p role="alert">Catalog suggestions could not be loaded. Enter an exact revision.</p>}
  </div>;
}
