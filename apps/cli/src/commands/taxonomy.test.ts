// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetApiClient, setApiBasePath, setReauthHandler, setTokenProvider } from "../utils/api-client.js";
import { registerExperimentTaxonomyReadout, registerRunTaxonomyCommand, registerTaxonomyCommands } from "./taxonomy.js";

describe("Scope taxonomy CLI", () => {
  const url = "https://scope.invalid";
  let directory: string;
  let program: Command;
  const priorExitCode = process.exitCode;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "scope-taxonomy-cli-"));
    program = new Command();
    registerTaxonomyCommands(program);
    registerExperimentTaxonomyReadout(program.command("experiment"));
    registerRunTaxonomyCommand(program.command("run"));
    setApiBasePath("/alternate");
    setTokenProvider(() => "unit-token");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(async () => {
    resetApiClient();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    process.exitCode = priorExitCode;
    await rm(directory, { recursive: true, force: true });
  });

  function run(args: string[]) {
    return program.parseAsync([...args, "--url", url], { from: "user" });
  }

  it("uses the central authenticated transport, including re-auth and project scoping", async () => {
    const fetch = vi.fn<(request: Request) => Promise<Response>>()
      .mockResolvedValueOnce(new Response("", { status: 401 }))
      .mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal("fetch", fetch);
    setReauthHandler(async () => { setTokenProvider(() => "renewed-token"); return true; });
    await run(["taxonomy", "list", "--project", "x/y"]);
    expect(fetch.mock.calls.map(([r]) => [r.url, r.headers.get("authorization")])).toEqual([
      [`${url}/alternate/taxonomies?projectId=x%2Fy`, "Bearer unit-token"],
      [`${url}/alternate/taxonomies?projectId=x%2Fy`, "Bearer renewed-token"],
    ]);
  });

  it("renders a failed export's API error without creating a file", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Revision unavailable" }, { status: 404 })));
    const dest = join(directory, "export.yaml");
    await run(["taxonomy", "export", "revision-id", "-o", dest]);
    expect(console.error).toHaveBeenCalledWith(expect.anything(), "Revision unavailable");
    expect(process.exitCode).toBe(1);
    await expect(readFile(dest)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("saves the exact attempt's gzip bytes and downloads the typed Experiment Markdown", async () => {
    const gzip = gzipSync('{"run":{"id":"attempt"}}');
    const fetch = vi.fn<(r: Request) => Promise<Response>>()
      .mockResolvedValueOnce(new Response(new Uint8Array(gzip)))
      .mockResolvedValueOnce(new Response("# Typed readout\n"));
    vi.stubGlobal("fetch", fetch);
    await run(["run", "taxonomy", "request", "attempt", "-o", join(directory, "run.gz")]);
    await run(["experiment", "taxonomy-readout", "exp", "--project", "p", "--format", "markdown", "-o", join(directory, "report.md")]);
    expect(await readFile(join(directory, "run.gz"))).toEqual(gzip);
    expect(await readFile(join(directory, "report.md"), "utf8")).toBe("# Typed readout\n");
    expect(fetch.mock.calls.map(([r]) => r.url)).toEqual([
      `${url}/alternate/requests/request/runs/attempt/taxonomy-evaluation/content`,
      `${url}/alternate/experiments/exp/taxonomy-readout/markdown?projectId=p`,
    ]);
  });

  it("queues a readout and sends both expected revisions in a single prompt edit", async () => {
    const requests: { url: string; method: string; body: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (r: Request) => {
      requests.push({ url: r.url, method: r.method, body: await r.text() });
      return Response.json({ status: "accepted" });
    }));
    await run(["experiment", "taxonomy-readout", "exp", "--project", "p", "--retry"]);
    const file = join(directory, "prompt.txt");
    await writeFile(file, "Assess the trace.");
    await run(["taxonomy", "edit-prompt", "root", "element", "--project", "p", "--taxonomy-revision", "tx-r1", "--element-revision", "el-r3", "--file", file]);
    expect(requests).toEqual([
      { url: `${url}/alternate/experiments/exp/taxonomy-readout/retry?projectId=p`, method: "POST", body: "" },
      { url: `${url}/alternate/taxonomies/root/elements/element/prompt?projectId=p`, method: "POST",
        body: JSON.stringify({ expectedTaxonomyRevisionId: "tx-r1", expectedElementRevisionId: "el-r3", prompt: "Assess the trace." }) },
    ]);
  });
});
