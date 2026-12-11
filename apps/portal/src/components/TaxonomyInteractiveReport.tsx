// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { TaxonomeReportView } from "taxonome-report";
import type { InteractiveReport } from "taxonomy-engine";
import { loadTaxonomyInteractiveReport, loadRetainedTaxonomyInteractiveReport, type InteractiveReference } from "@/lib/taxonomy-interactive";

type Props = {
  projectId: string;
  experimentId: string;
  executionId: string;
  taxonomyRevisionId: string;
  reference: Extract<InteractiveReference, { status: "done" }>;
};

/** Thin authenticated host: all report rendering stays in trusted build-time Observable code. */
export function TaxonomyInteractiveReport({ projectId, experimentId, executionId, taxonomyRevisionId, reference }: Props) {
  const { generation, memberCount, partCount, contentIntegrity } = reference;
  const { sizeBytes, sha256 } = contentIntegrity;
  const loadReport = useCallback((signal: AbortSignal) => loadTaxonomyInteractiveReport({
    projectId, experimentId, executionId, taxonomyRevisionId,
    reference: { status: "done", schemaVersion: "taxonome/interactive-report/v1",
      generation, memberCount, partCount, contentIntegrity: { sizeBytes, sha256 } }, signal,
  }), [projectId, experimentId, executionId, taxonomyRevisionId, generation, memberCount, partCount, sizeBytes, sha256]);
  return <TaxonomeReportHost loadReport={loadReport} />;
}

/** Reuses the same trusted renderer without claiming historical data is a live native assessment. */
export function RetainedTaxonomeReport({ reportId, contentIntegrity, presentation }: {
  reportId: string; contentIntegrity: { sizeBytes: number; sha256: string }; presentation?: unknown;
}) {
  const { sizeBytes, sha256 } = contentIntegrity;
  const loadReport = useCallback((signal: AbortSignal) => loadRetainedTaxonomyInteractiveReport({
    reportId, contentIntegrity: { sizeBytes, sha256 }, signal,
  }), [reportId, sizeBytes, sha256]);
  return <TaxonomeReportHost loadReport={loadReport} presentation={presentation} />;
}

function TaxonomeReportHost({ loadReport, presentation }: {
  loadReport: (signal: AbortSignal) => Promise<InteractiveReport>; presentation?: unknown;
}) {
  const root = useRef<HTMLDivElement>(null);
  const view = useRef<TaxonomeReportView | undefined>(undefined);
  const location = useLocation();
  const navigate = useNavigate();
  const navigation = useRef({ location, navigate });
  navigation.current = { location, navigate };
  const [state, setState] = useState<{ status: "loading" | "ready" | "failed"; error?: string }>({ status: "loading" });
  const onFindingChange = useCallback((id: string) => {
    const { location, navigate } = navigation.current;
    const hash = `#finding=${encodeURIComponent(id)}`;
    if (location.hash !== hash) navigate({ pathname: location.pathname, search: location.search, hash }, { replace: true });
  }, []);

  useEffect(() => {
    const finding = findingFromHash(location.hash);
    if (finding) view.current?.navigateToFinding(finding);
  }, [location.hash]);

  useEffect(() => {
    const update = () => view.current?.setTheme(document.documentElement.classList.contains("dark") ? "dark" : "light");
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let mounted: TaxonomeReportView | undefined;
    setState({ status: "loading" });
    // Both loading and delayed module initialization are fenced to this exact account/execution/generation.
    void Promise.all([
      loadReport(controller.signal),
      import("taxonome-report"),
    ]).then(async ([report, renderer]) => {
      if (controller.signal.aborted || !root.current) return;
      const instance = await renderer.mountTaxonomeReport(root.current, { report, presentation, signal: controller.signal,
        theme: document.documentElement.classList.contains("dark") ? "dark" : "light",
        initialFinding: findingFromHash(navigation.current.location.hash), onFindingChange });
      if (controller.signal.aborted) { instance.dispose(); return; }
      mounted = instance;
      view.current = instance;
      instance.setTheme(document.documentElement.classList.contains("dark") ? "dark" : "light");
      const currentFinding = findingFromHash(navigation.current.location.hash);
      if (currentFinding) instance.navigateToFinding(currentFinding);
      setState({ status: "ready" });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        controller.abort();
        setState({ status: "failed", error: error instanceof Error ? error.message : "The complete report could not be opened." });
      }
    });
    return () => {
      controller.abort();
      mounted?.dispose();
      if (view.current === mounted) view.current = undefined;
    };
  }, [loadReport, presentation, onFindingChange]);

  return <section aria-label="Interactive Taxonome report">
    {state.status === "loading" && <p role="status">Loading the complete interactive report…</p>}
    {state.status === "failed" && <p role="alert">{state.error} JSON and Markdown downloads remain available.</p>}
    <div ref={root} />
  </section>;
}

function findingFromHash(hash: string): string | undefined {
  if (!hash.startsWith("#finding=")) return undefined;
  try { return decodeURIComponent(hash.slice("#finding=".length)) || undefined; } catch { return undefined; }
}
