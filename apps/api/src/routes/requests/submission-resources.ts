// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { resolveResourceParams, type ResourceBinding, type ResourceBindingSpec, type ResourceRevisionDocument } from "shared";
import type { RouteContext } from "../../route-context.js";

type ResourceBindingSpecInput = string | ResourceBindingSpec;

function normalizeResourceBindingSpec(input: ResourceBindingSpecInput): ResourceBindingSpec {
  return typeof input === "string" ? { ref: input } : input;
}

export function normalizeResourceBindingSpecs(input: unknown): ResourceBindingSpec[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const specs = input
    .map((item) => {
      if (typeof item === "string") {
        const ref = item.trim();
        return ref ? { ref } : undefined;
      }
      if (item && typeof item === "object" && typeof (item as { ref?: unknown }).ref === "string") {
        const ref = (item as { ref: string }).ref.trim();
        if (!ref) return undefined;
        const params = (item as { params?: unknown }).params;
        return {
          ref,
          ...(params && typeof params === "object" ? { params: params as Record<string, string> } : {}),
        };
      }
      return undefined;
    })
    .filter((spec): spec is ResourceBindingSpec => spec !== undefined);
  return specs.length > 0 ? specs : undefined;
}

async function resolveResourceRevision(
  ctx: RouteContext,
  projectId: string,
  spec: string,
): Promise<ResourceRevisionDocument | null> {
  const at = spec.lastIndexOf("@r");
  const slug = at > 0 ? spec.slice(0, at) : spec;
  const revisionNumber = at > 0 ? Number(spec.slice(at + 2)) : undefined;

  let revision: ResourceRevisionDocument | null = null;
  if (revisionNumber !== undefined && Number.isInteger(revisionNumber) && revisionNumber > 0) {
    const resource = await ctx.resourceStore.getBySlug(projectId, slug);
    revision = resource
      ? await ctx.resourceRevisionStore.getByNumber(resource._id, revisionNumber)
      : null;
  } else {
    // A bare spec is a slug or a revision id; try both before failing.
    const resource = await ctx.resourceStore.getBySlug(projectId, spec);
    revision = resource
      ? await ctx.resourceRevisionStore.getLatest(resource._id)
      : await ctx.resourceRevisionStore.get(spec);
  }

  if (revision && revision.projectId !== projectId) return null;
  return revision;
}

export async function resolveResourceBindings(
  ctx: RouteContext,
  projectId: string,
  requestedSpecs: ResourceBindingSpec[] | undefined,
  profileSpecs: ResourceBindingSpec[] | undefined,
): Promise<{ bindings?: ResourceBinding[]; conflicts: string[]; errors: string[] }> {
  const conflicts: string[] = [];
  const errors: string[] = [];
  const effectiveSpecs = profileSpecs ?? requestedSpecs;
  if (!effectiveSpecs || effectiveSpecs.length === 0) return { conflicts, errors };

  if (profileSpecs && requestedSpecs && requestedSpecs.length > profileSpecs.length) {
    conflicts.push(`resources: sent ${requestedSpecs.length} binding(s), profile requires ${profileSpecs.length}`);
  }

  const bindings: ResourceBinding[] = [];
  for (let index = 0; index < effectiveSpecs.length; index += 1) {
    const profileSpec = profileSpecs?.[index];
    const runSpec = requestedSpecs?.[index];
    const effectiveSpec = normalizeResourceBindingSpec(profileSpec ?? runSpec!);

    const revision = await resolveResourceRevision(ctx, projectId, effectiveSpec.ref);
    if (!revision) {
      errors.push(`Resource '${effectiveSpec.ref}' not found in this project`);
      continue;
    }

    let runParams = runSpec?.params;
    if (profileSpec && runSpec) {
      const normalizedRunSpec = normalizeResourceBindingSpec(runSpec);
      const runRevision = await resolveResourceRevision(ctx, projectId, normalizedRunSpec.ref);
      if (!runRevision) {
        errors.push(`Resource '${normalizedRunSpec.ref}' not found in this project`);
        runParams = undefined;
      } else if (runRevision._id !== revision._id) {
        conflicts.push(`resources[${index}].ref: sent "${normalizedRunSpec.ref}", profile requires "${effectiveSpec.ref}"`);
        runParams = undefined;
      }
    }

    const result = resolveResourceParams({
      parameters: revision.parameters,
      profileParams: profileSpec?.params,
      runParams,
      ref: revision.ref,
    });
    conflicts.push(...result.conflicts);
    errors.push(...result.errors);
    bindings.push({
      ref: revision.ref,
      revisionId: revision._id,
      params: result.params,
    });
  }

  return { bindings, conflicts, errors };
}
