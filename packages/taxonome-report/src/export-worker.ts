// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { parentPort, workerData } from "node:worker_threads";
import { exportTaxonomeHtml, type TaxonomeHtmlOptions } from "./export.js";

// Only the internal Node exporter creates this worker; no user-supplied code is evaluated.
const input: Omit<TaxonomeHtmlOptions, "content" | "signal"> & { content: ArrayBuffer } = workerData;
const html = await exportTaxonomeHtml({ ...input, content: new Uint8Array(input.content) });
parentPort!.postMessage(html);
