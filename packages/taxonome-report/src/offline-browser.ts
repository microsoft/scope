// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { mountTaxonomeReport } from "./index.js";

/** Decode inert, byte-preserving attachments; no network or application session is needed. */
function attachment(id: string): Uint8Array {
  const content = document.getElementById(id)?.textContent;
  if (!content) throw new Error(`Missing offline attachment: ${id}`);
  return Uint8Array.from(atob(content.trim()), character => character.charCodeAt(0));
}

async function mount(): Promise<void> {
  const host = document.getElementById("report");
  const sourceLink = document.getElementById("source-json");
  if (!host || !(sourceLink instanceof HTMLAnchorElement)) throw new Error("Missing offline report surface");
  const original = attachment("report-json");
  const report: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(original));
  const presentation: unknown = JSON.parse(new TextDecoder().decode(attachment("report-presentation")));
  sourceLink.href = URL.createObjectURL(new Blob([new Uint8Array(original).buffer], { type: "application/json" }));
  const view = await mountTaxonomeReport(host, {
    report, presentation, theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
    initialFinding: new URLSearchParams(location.hash.slice(1)).get("finding") ?? undefined,
    onFindingChange: id => { location.hash = new URLSearchParams({ finding: id }).toString(); },
  });
  window.addEventListener("hashchange", () => {
    const id = new URLSearchParams(location.hash.slice(1)).get("finding");
    if (id) view.navigateToFinding(id);
  });
  document.getElementById("load-status")?.remove();
  document.documentElement.dataset.reportReady = "true";
}

void mount().catch((error: unknown) => {
  const status = document.getElementById("load-status");
  if (status) {
    status.setAttribute("role", "alert");
    status.textContent = `Could not render the offline report: ${error instanceof Error ? error.message : String(error)}`;
  }
  console.error(error);
});
