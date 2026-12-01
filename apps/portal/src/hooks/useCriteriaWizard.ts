// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useState, useMemo, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { getSelectedProjectId } from "@/lib/project-scope";
import { slugify } from "@/lib/utils";
import { toast } from "sonner";
import { gatesSatisfyInvariant, type GateId } from "@/lib/gates";
import type { CriterionKind, CriterionSubject, TaxonomyElementId } from "@/types";

export interface UseCriteriaWizardOptions {
  /** Pre-populated parent dependency IDs */
  initialDependsOn?: string[];
  /** Pre-populated gate compatibility (defaults to ["select"]) */
  initialGates?: GateId[];
  /** Gates that cannot be unselected in the gate picker (e.g. inline creation) */
  lockedGates?: GateId[];
  initialKind?: CriterionKind;
  initialTaxonomyElementId?: TaxonomyElementId;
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
  initialTaxonomyElementId,
  initialSubject = "run",
  onSuccess,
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
  const [taxonomyElementId, setTaxonomyElementId] = useState<TaxonomyElementId | undefined>(initialTaxonomyElementId);
  const [subject, setSubject] = useState<CriterionSubject>(initialSubject);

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
  const candidates = useMemo(() => {
    if (!existingCriteria) return undefined;
    const parents = new Set<string>();
    const children = new Set<string>();
    for (const c of existingCriteria) {
      if (c.id === id.trim() || (c.kind ?? "gate") !== kind) continue;
      if (kind === "observation" || gatesSatisfyInvariant(c.gates, gates)) parents.add(c.id);
      if (kind === "observation" || gatesSatisfyInvariant(gates, c.gates)) children.add(c.id);
    }
    return { parents, children };
  }, [existingCriteria, gates, id, kind]);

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
  }, [gates, kind]);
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
      const children = candidates ? retainEligible(data.suggestedChildren, candidates.children) : [];
      setSuggestedParents(parents);
      setDependsOn((prev) => [...new Set([...prev, ...parents])]);
      setSuggestedChildren(children);
      setAcceptedChildren(children);
      // Prefill the evaluation subject from the AI suggestion (observations
      // only; the toggle is hidden for gates). User can still override it.
      if (input.kind === "observation" && data.suggestedSubject) {
        setSubject(data.suggestedSubject);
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
    onSuccess: async (data) => {
      // Update accepted children to depend on the new criterion. These updates are
      // non-blocking (the criterion is already created), but failures must be
      // surfaced — otherwise a detected child dependency that can't be linked
      // (e.g. it would introduce a cycle) is silently lost.
      const failedChildren: string[] = [];
      await Promise.allSettled(
        acceptedChildren.map(async (childId) => {
          try {
            const child = await api.getCriterion(childId);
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
      toast.success(`Criterion "${data.id}" created`);
      if (failedChildren.length > 0) {
        toast.warning(
          `Created "${data.id}", but couldn't link ${failedChildren.length} child ` +
            `${failedChildren.length === 1 ? "criterion" : "criteria"} ` +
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
    if (!id.trim() || !prompt.trim()) return;
    createMutation.mutate({
      id: id.trim(),
      prompt: prompt.trim(),
      dependsOn: dependsOn.length > 0 ? dependsOn : undefined,
      ...(kind === "gate" ? { gates } : {}),
      kind,
      ...(kind === "observation" && taxonomyElementId ? { taxonomyElementId } : {}),
      ...(kind === "observation" ? { subject } : {}),
    });
  }, [id, prompt, dependsOn, gates, kind, taxonomyElementId, subject, createMutation]);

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
    setTaxonomyElementId(initialTaxonomyElementId);
    setSubject(initialSubject);
    setPrompt("");
    setAiGenerated(false);
    setSuggestedParents([]);
    setSuggestedChildren([]);
    setAcceptedChildren([]);
  }, [initialDependsOn, initialGates, initialKind, initialTaxonomyElementId, initialSubject]);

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
    taxonomyElementId,
    setTaxonomyElementId,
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
