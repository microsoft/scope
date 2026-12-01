// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useState, useMemo, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { getSelectedProjectId } from "@/lib/project-scope";
import { eligibleDependencies } from "@/lib/criterion-dependencies";
import { slugify } from "@/lib/utils";
import { toast } from "sonner";
import { gatesSatisfyInvariant, type GateId } from "@/lib/gates";
import type { CriterionKind, CriterionSubject } from "@/types";

export interface UseCriteriaWizardOptions {
  /** Pre-populated parent dependency IDs */
  initialDependsOn?: string[];
  /** Pre-populated gate compatibility (defaults to ["select"]) */
  initialGates?: GateId[];
  /** Gates that cannot be unselected in the gate picker (e.g. inline creation) */
  lockedGates?: GateId[];
  initialKind?: CriterionKind;
  /** User-facing entity name for notifications. */
  entityLabel?: "Criterion" | "Observation";
  /** Pre-populated evaluation subject (observations default to "run"). */
  initialSubject?: CriterionSubject;
  /** Called with the new criterion ID after successful creation */
  onSuccess: (id: string) => void;
}

/** Preserve the state reference when a catalog refresh does not remove any IDs. */
function retainEligible(ids: string[], eligible: Set<string>): string[] {
  const kept = ids.filter((id) => eligible.has(id));
  return kept.length === ids.length ? ids : kept;
}

interface GenerationInput {
  behavior: string;
  gates?: GateId[];
  kind: CriterionKind;
  generation: number;
  projectId?: string;
}

export function useCriteriaWizard({
  initialDependsOn = [],
  initialGates,
  lockedGates,
  initialKind = "gate",
  initialSubject = "run",
  onSuccess,
  entityLabel = "Criterion",
}: UseCriteriaWizardOptions) {
  const queryClient = useQueryClient();

  // Wizard step (1 or 2)
  const [step, setStep] = useState(1);

  // Step 1 fields
  const [behavior, setBehavior] = useState("");
  const [id, setId] = useState("");
  const [idManuallyEdited, setIdManuallyEdited] = useState(false);
  const [dependsOn, setDependsOn] = useState<string[]>(initialDependsOn);
  const [gates, setGates] = useState<GateId[] | undefined>(initialGates ?? ["select"]);
  const [kind, setKind] = useState<CriterionKind>(initialKind);
  const [subject, setSubjectValue] = useState<CriterionSubject>(initialSubject);
  const subjectManuallyEdited = useRef(false);
  const setSubject = (value: CriterionSubject) => {
    subjectManuallyEdited.current = true;
    setSubjectValue(value);
  };

  // Step 2 fields
  const [prompt, setPrompt] = useState("");
  const [aiGenerated, setAiGenerated] = useState(false);

  // AI-suggested dependencies
  const [suggestedParents, setSuggestedParents] = useState<string[]>([]);
  const [suggestedChildren, setSuggestedChildren] = useState<string[]>([]);
  const [acceptedChildren, setAcceptedChildren] = useState<string[]>([]);

  // Fetch existing criteria to detect duplicate IDs (uses same cache as CriteriaPicker)
  const { data: existingCriteria, isLoading: criteriaLoading } = useQuery({
    queryKey: ["criteria"],
    queryFn: () => api.listCriteria(),
  });

  // ID validation
  const idValid = useMemo(() => /^[a-z][a-z0-9_]*$/.test(id), [id]);
  const idExists = useMemo(
    () => existingCriteria?.some((c) => c.id === id.trim()) ?? false,
    [id, existingCriteria],
  );
  const canContinue =
    behavior.trim().length > 0 &&
    id.trim().length > 0 &&
    idValid &&
    !idExists &&
    !criteriaLoading &&
    (kind === "observation" || !!gates?.length);

  // Apply the same kind and directional gate checks to manual and generated
  // selections. Do not remove pre-filled parents until the project catalog loads.
  const candidates = useMemo(() =>
    existingCriteria && eligibleDependencies(existingCriteria, id.trim(), kind, gates),
  [existingCriteria, gates, id, kind]);

  useEffect(() => {
    if (!candidates) return;
    setDependsOn((prev) => retainEligible(prev, candidates.parents));
    setSuggestedParents((prev) => retainEligible(prev, candidates.parents));
    setAcceptedChildren((prev) => retainEligible(prev, candidates.children));
    setSuggestedChildren((prev) => retainEligible(prev, candidates.children));
  }, [candidates]);

  // Ignore out-of-order completions and requests from before a kind/gate edit
  // or dialog reset, even if the user later returns to the original selection.
  const generation = useRef(0);
  useLayoutEffect(() => {
    generation.current++;
  }, [gates, kind, behavior, id]);
  const isCurrentGeneration = (input: GenerationInput) =>
    input.generation === generation.current && input.projectId === getSelectedProjectId();

  // Auto-suggest ID from behavior (unless manually edited)
  const handleBehaviorChange = useCallback(
    (value: string) => {
      setBehavior(value);
      if (!idManuallyEdited) {
        setId(slugify(value));
      }
    },
    [idManuallyEdited],
  );

  // Generate prompt mutation
  const generateMutation = useMutation({
    mutationFn: (input: GenerationInput) =>
      api.generateCriteriaPrompt(input.behavior, undefined, input.gates, input.kind),
    onSuccess: (data, input) => {
      if (!isCurrentGeneration(input)) return;
      setPrompt(data.prompt);
      setAiGenerated(true);
      // The id is intentionally NOT updated from the AI's suggestion: it stays the
      // slugified behavior name (or the user's manual edit) chosen in step 1, so it
      // never changes out from under the user when the generated prompt arrives.
      const parents = candidates ? retainEligible(data.suggestedParents, candidates.parents) : [];
      const children = candidates ? retainEligible(data.suggestedChildren, candidates.children)
        .filter((child) => !parents.includes(child) && !dependsOn.includes(child)) : [];
      setSuggestedParents(parents);
      setDependsOn((prev) => [...new Set([...prev, ...parents])]);
      setSuggestedChildren(children);
      setAcceptedChildren(children);
      // Prefill the evaluation subject from the AI suggestion (observations
      // only; the toggle is hidden for gates). User can still override it.
      if (input.kind === "observation" && data.suggestedSubject && !subjectManuallyEdited.current) {
        setSubjectValue(data.suggestedSubject);
      }
    },
    onError: (_error, input) => {
      if (!isCurrentGeneration(input)) return;
      // LLM unavailable — proceed with empty prompt for manual entry
      setPrompt("");
      setAiGenerated(false);
      setSuggestedParents([]);
      setSuggestedChildren([]);
      setAcceptedChildren([]);
    },
  });

  const generate = () => generateMutation.mutate({
    behavior: behavior.trim(),
    gates: kind === "gate" ? gates : undefined,
    kind,
    generation: ++generation.current,
    projectId: getSelectedProjectId(),
  });

  // Create criterion mutation
  const createMutation = useMutation({
    mutationFn: api.createCriterion,
    onSuccess: async (data, input) => {
      // Update accepted children to depend on the new criterion. These updates are
      // non-blocking (the criterion is already created), but failures must be
      // surfaced — otherwise a detected child dependency that can't be linked
      // (e.g. it would introduce a cycle) is silently lost.
      const failedChildren: string[] = [];
      await Promise.allSettled(
        acceptedChildren.map(async (childId) => {
          try {
            const child = await api.getCriterion(childId);
            // The child can be edited between suggestion and save.
            if ((child.kind ?? "gate") !== (input.kind ?? "gate") ||
                (input.kind !== "observation" && !gatesSatisfyInvariant(input.gates, child.gates))) {
              failedChildren.push(childId);
              return;
            }
            const existingDeps = child.dependsOn ?? [];
            if (!existingDeps.includes(data.id)) {
              await api.updateCriterion(childId, {
                dependsOn: [...existingDeps, data.id],
              });
            }
          } catch (err) {
            failedChildren.push(childId);
            console.warn(`Failed to link child criterion ${childId}`, err);
          }
        }),
      );
      queryClient.invalidateQueries({ queryKey: ["criteria"] });
      toast.success(`${entityLabel} "${data.id}" created`);
      if (failedChildren.length > 0) {
        const childLabel = entityLabel === "Observation"
          ? failedChildren.length === 1 ? "observation" : "observations"
          : failedChildren.length === 1 ? "criterion" : "criteria";
        toast.warning(
          `Created "${data.id}", but couldn't link ${failedChildren.length} child ` +
            `${childLabel} ` +
            `(${failedChildren.join(", ")}). Add the dependency manually.`,
        );
      }
      onSuccess(data.id);
    },
  });

  // Step 1 → Step 2
  const handleContinue = () => {
    setStep(2);
    generate();
  };

  // Step 2 → Submit
  const handleCreate = useCallback(() => {
    if (!id.trim() || !prompt.trim() || generateMutation.isPending) return;
    const parents = candidates ? retainEligible(dependsOn, candidates.parents) : [];
    createMutation.mutate({
      id: id.trim(),
      prompt: prompt.trim(),
      dependsOn: parents.length > 0 ? parents : undefined,
      ...(kind === "gate" ? { gates } : {}),
      kind,
      ...(kind === "observation" ? { subject } : {}),
    });
  }, [id, prompt, dependsOn, gates, kind, subject, createMutation, candidates, generateMutation.isPending]);

  // Regenerate prompt
  const handleRegenerate = () => {
    setSuggestedParents([]);
    setSuggestedChildren([]);
    setAcceptedChildren([]);
    generate();
  };

  // Reset all state to initial values
  const reset = useCallback(() => {
    generation.current++;
    setStep(1);
    setBehavior("");
    setId("");
    setIdManuallyEdited(false);
    setDependsOn(initialDependsOn);
    setGates(initialGates ?? ["select"]);
    setKind(initialKind);
    setSubjectValue(initialSubject);
    subjectManuallyEdited.current = false;
    setPrompt("");
    setAiGenerated(false);
    setSuggestedParents([]);
    setSuggestedChildren([]);
    setAcceptedChildren([]);
  }, [initialDependsOn, initialGates, initialKind, initialSubject]);

  return {
    // State
    step,
    setStep,
    behavior,
    id,
    setId,
    idManuallyEdited,
    setIdManuallyEdited,
    dependsOn,
    setDependsOn,
    gates,
    setGates,
    lockedGates,
    kind,
    setKind,
    subject,
    setSubject,
    prompt,
    setPrompt,
    aiGenerated,
    setAiGenerated,
    suggestedParents,
    suggestedChildren,
    acceptedChildren,
    setAcceptedChildren,

    // Computed
    idValid,
    idExists,
    criteriaLoading,
    canContinue,
    canCreate: !!prompt.trim() && !generateMutation.isPending && !createMutation.isPending,
    compatibleParents: candidates?.parents,
    compatibleChildren: candidates?.children,

    // Callbacks
    handleBehaviorChange,
    handleContinue,
    handleCreate,
    handleRegenerate,
    reset,

    // Mutations
    generateMutation,
    createMutation,
  };
}

export type CriteriaWizardState = ReturnType<typeof useCriteriaWizard>;
