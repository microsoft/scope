// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useId } from "react";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { CriterionSubject } from "@/types";

/** Reuse the same scope choices when defining, reviewing, and editing an observation. */
export function ObservationSubjectField({ value, onChange }: {
  value: CriterionSubject;
  onChange: (value: CriterionSubject) => void;
}) {
  const id = useId();
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>Evaluation subject</Label>
      <Select value={value} onValueChange={(next) => onChange(next === "iteration" ? "iteration" : "run")}>
        <SelectTrigger id={id}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="run">Whole run — evaluated once across all iterations</SelectItem>
          <SelectItem value="iteration">Per iteration — evaluated on each iteration in isolation</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}
