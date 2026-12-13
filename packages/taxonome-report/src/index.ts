// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Runtime } from "@observablehq/runtime";
import { define } from "#compiled/template";
import { configureReportSurface } from "#compiled/renderer";
import styles from "#compiled/styles";

/** Complete JSON must already pass the engine's full interactive-report validation. */
export interface TaxonomeReportOptions {
  /** Authoritative complete JSON, validated by the authenticated application boundary. */
  report: unknown;
  /** Optional report-presentation configuration; never executable Markdown. */
  presentation?: unknown;
  /** Initial color mode; defaults to the document's recorded Scope theme. */
  theme?: "light" | "dark";
  /** Cancels pending mounting and disposes an already mounted report. */
  signal?: AbortSignal;
  /** Exact retained evaluation ID to select without changing the report's baseline. */
  initialFinding?: string;
  /** Lets the host update its own URL; the embedded renderer never owns global history. */
  onFindingChange?: (id: string) => void;
}

/** A mounted, isolated report. Disposing also invalidates pending Observable work. */
export interface TaxonomeReportView {
  dispose(): void;
  navigateToFinding(id: string): void;
  setTheme(theme: "light" | "dark"): void;
}

const roots = new WeakMap<HTMLElement, ShadowRoot>();
const active = new WeakMap<HTMLElement, TaxonomeReportView>();

/** Mounts build-compiled repository Markdown with injected data, never artifact scripts or URLs. */
export async function mountTaxonomeReport(
  element: HTMLElement,
  options: TaxonomeReportOptions,
): Promise<TaxonomeReportView> {
  options.signal?.throwIfAborted();
  active.get(element)?.dispose();
  if (element.shadowRoot && !roots.has(element)) {
    throw new Error("Taxonome requires an unused mount element, not an existing third-party ShadowRoot");
  }
  const root = roots.get(element) ?? element.attachShadow({ mode: "open" });
  roots.set(element, root);
  const sheet = element.ownerDocument.createElement("style");
  sheet.textContent = styles;
  const layout = element.ownerDocument.createElement("div");
  layout.className = "taxonome-embedded-root";
  root.replaceChildren(sheet, layout);
  const documentTheme = element.ownerDocument.documentElement;
  element.dataset.theme = options.theme ?? (
    documentTheme.classList.contains("dark") || documentTheme.dataset.theme === "dark" ? "dark" : "light"
  );

  const controller = new AbortController();
  const runtime = new Runtime();
  const module = runtime.module();
  const findingListeners = new Set<(id: string) => void>();
  const themeListeners = new Set<() => void>();
  let disposed = false;
  const view: TaxonomeReportView = {
    dispose() {
      if (disposed) return;
      disposed = true;
      controller.abort();
      runtime.dispose();
      options.signal?.removeEventListener("abort", abort);
      findingListeners.clear();
      themeListeners.clear();
      if (active.get(element) === view) {
        active.delete(element);
        root.replaceChildren();
      }
    },
    navigateToFinding(id) {
      if (!disposed) for (const listener of findingListeners) listener(id);
    },
    setTheme(theme) {
      if (disposed || element.dataset.theme === theme) return;
      element.dataset.theme = theme;
      for (const listener of themeListeners) listener();
    },
  };
  const abort = () => view.dispose();
  active.set(element, view);
  options.signal?.addEventListener("abort", abort, { once: true });

  // FileAttachment is a data lookup, not a path or fetch operation.
  module.define("FileAttachment", [], () => (name: string) => {
    if (name === "./report.json") return { json: async () => options.report };
    if (name === "./presentation.json") return { json: async () => options.presentation ?? {} };
    throw new Error(`Unsupported Taxonome attachment '${name}'`);
  });
  module.define("display", [], () => (surface: unknown) => {
    controller.signal.throwIfAborted();
    if (!(surface instanceof HTMLElement)) throw new Error("Trusted report cell did not display an element");
    configureReportSurface(surface, {
      embedded: true, signal: controller.signal, initialFinding: options.initialFinding,
      onFindingChange: options.onFindingChange,
      subscribeFinding(listener) { findingListeners.add(listener); return () => findingListeners.delete(listener); },
      subscribeTheme(listener) { themeListeners.add(listener); return () => themeListeners.delete(listener); },
    });
    layout.append(surface);
  });
  define(cell => {
    const name = `report-cell-${cell.id}`;
    module.define(name, cell.inputs ?? [], cell.body);
    for (const output of cell.outputs ?? []) {
      module.define(output, [name], value => {
        if (typeof value !== "object" || value === null || !(output in value)) {
          throw new Error(`Trusted report cell omitted '${output}'`);
        }
        return Reflect.get(value, output);
      });
    }
  });
  try {
    // Keep an observed root alive for the mount's lifetime, not a transient value() lookup.
    await new Promise<void>((resolve, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
      module.variable({
        fulfilled(value) {
          if (typeof value !== "function") reject(new Error("Trusted report cell omitted its disposal function"));
          else resolve();
        },
        rejected: reject,
      }).define("report-host-ready", ["dispose"], value => value);
    });
    controller.signal.throwIfAborted();
    return view;
  } catch (error) {
    const aborted = controller.signal.aborted;
    view.dispose();
    if (aborted) controller.signal.throwIfAborted();
    throw error;
  }
}
