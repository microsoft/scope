// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Command, Option } from "commander";
import { parse as parseYaml } from "yaml";
import { configureHelp } from "../utils/helpFormatter.js";
import {
  getDefaultApiUrl,
  withProjectOption,
} from "../utils/shared.js";
import { apiFetch, readApiError, type ApiFetchInit } from "../utils/api-client.js";
import { requireProjectId } from "../utils/config.js";
import { errorText, successText } from "../utils/style.js";
import { downloadPartitionedReadout, downloadCompleteTaxonomyReadout } from "../utils/taxonomy-readout-download.js";

async function request(
  baseUrl: string,
  path: string,
  init?: ApiFetchInit,
): Promise<unknown> {
  const response = await apiFetch(baseUrl, path, init);
  if (!response.ok) throw await readApiError(response);
  return response.status === 204 ? undefined : await response.json() as unknown;
}

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function contentFromFile(path: string): unknown {
  return parseYaml(readFileSync(resolve(path), "utf8")) as unknown;
}

/** Fetch the validated exact-run JSON, or save the compressed artifact without text conversion. */
export function registerRunTaxonomyCommand(run: Command): void {
  withProjectOption(run.command("taxonomy <requestId> <runId>")
    .description("Show the exact run's Taxonome result, or save its .json.gz artifact")
    .option("-o, --output <path>", "Destination .json.gz file")
    .option("--assessment-id <id>", "Open a previously published assessment for this exact attempt")
    .option("-u, --url <url>", "API base URL", getDefaultApiUrl()))
    .action(async (requestId, runId, options) => {
      try {
        const path = `/requests/${encodeURIComponent(requestId)}/runs/${encodeURIComponent(runId)}/taxonomy-evaluation`;
        const selector = options.assessmentId ? `?assessmentId=${encodeURIComponent(options.assessmentId)}` : "";
        const scoped = options.assessmentId || options.project ? { projectId: requireProjectId(options.project) } : undefined;
        if (!options.output) { print(await request(options.url, `${path}/json${selector}`, scoped)); return; }
        const response = await apiFetch(options.url, `${path}/content${selector}`, scoped);
        if (!response.ok) throw await readApiError(response);
        writeFileSync(resolve(options.output), Buffer.from(await response.arrayBuffer()));
        console.log(successText(`Saved Taxonome result to ${options.output}`));
      } catch (error) {
        console.error(errorText("Error:"), error instanceof Error ? error.message : error);
        process.exitCode = 1;
      }
    });

  withProjectOption(run.command("taxonomy-history <requestId> <runId> [assessmentId]")
    .description("List assessment metadata, or inspect a published assessment and its origin")
    .option("--limit <count>", "Number of entries per page (maximum 100)")
    .option("--after <cursor>", "Opaque cursor returned by the previous page")
    .option("-u, --url <url>", "API base URL", getDefaultApiUrl()))
    .action(async (requestId, runId, assessmentId, options) => {
      try {
        const path = `/requests/${encodeURIComponent(requestId)}/runs/${encodeURIComponent(runId)}/taxonomy-assessments`;
        const params = new URLSearchParams();
        if (options.limit) params.set("limit", options.limit);
        if (options.after) params.set("after", options.after);
        if (assessmentId && params.size) throw new Error("Paging options apply only to history lists");
        const suffix = assessmentId ? `/${encodeURIComponent(assessmentId)}` : params.size ? `?${params}` : "";
        print(await request(options.url, path + suffix, { projectId: requireProjectId(options.project) }));
      } catch (error) {
        console.error(errorText("Error:"), error instanceof Error ? error.message : error);
        process.exitCode = 1;
      }
    });
}

/** Generation returns the accepted job status; artifact downloads are explicit GETs. */
export function registerExperimentTaxonomyReadout(experiment: Command): void {
  withProjectOption(experiment.command("taxonomy-readout <id>")
    .description("Inspect, generate, or download the pinned Experiment's typed Taxonome readout")
    .addOption(new Option("--retry", "Queue generation or regeneration").conflicts("format"))
    .addOption(new Option("--format <format>", "Download the completed artifact instead of status").choices(["json", "markdown", "interactive-json", "interactive-html"]))
    .addOption(new Option("--execution <id>", "Read the immutable published outcome of a specific execution").conflicts("retry"))
    .option("-o, --output <path>", "Write the response to a file instead of stdout")
    .option("-u, --url <url>", "API base URL", getDefaultApiUrl()))
    .action(async (id, options) => {
      try {
        if (options.format === "interactive-json" || options.format === "interactive-html") {
          if (options.format === "interactive-html" && !options.output) throw new Error("Offline HTML requires -o <path>");
          await downloadCompleteTaxonomyReadout(options.url, `/experiments/${encodeURIComponent(id)}/taxonomy-readout`,
            requireProjectId(options.project), options.output, options.execution, options.format === "interactive-html");
          return;
        }
        const suffix = options.retry ? "/retry" : options.format ? `/${options.format}` : "";
        const path = `/experiments/${encodeURIComponent(id)}/taxonomy-readout${suffix}${options.execution ? `?executionId=${encodeURIComponent(options.execution)}` : ""}`;
        const projectId = requireProjectId(options.project);
        const response = await apiFetch(options.url, path, {
          projectId,
          method: options.retry ? "POST" : "GET",
        });
        if (!response.ok) throw await readApiError(response);
        if (options.format === "json" && response.headers.has("X-Taxonome-Parts")) {
          await downloadPartitionedReadout(response, options.url, path, projectId, options.output);
          return;
        }
        const content = await response.text();
        if (options.output) writeFileSync(resolve(options.output), content);
        else console.log(content);
      } catch (error) {
        console.error(errorText("Error:"), error instanceof Error ? error.message : error);
        process.exitCode = 1;
      }
    });
}

/** Registers API-backed taxonomy and taxonomy-element commands. */
export function registerTaxonomyCommands(program: Command): void {
  const taxonomy = program
    .command("taxonomy")
    .description("Manage Taxonome taxonomies and immutable revisions")
    .action(() => taxonomy.help());
  configureHelp(taxonomy);

  withProjectOption(taxonomy.command("edit-prompt <id> <elementId>")
    .description("Update the selected prompt and pin it in one new taxonomy revision")
    .requiredOption("--taxonomy-revision <id>", "Expected taxonomy revision database ID")
    .requiredOption("--element-revision <id>", "Expected element revision database ID")
    .requiredOption("--file <path>", "UTF-8 prompt text")
    .option("-u, --url <url>", "API base URL", getDefaultApiUrl()))
    .action(async (id, elementId, options) => {
      try {
        print(await request(options.url, `/taxonomies/${encodeURIComponent(id)}/elements/${encodeURIComponent(elementId)}/prompt`, {
          projectId: requireProjectId(options.project),
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            expectedTaxonomyRevisionId: options.taxonomyRevision,
            expectedElementRevisionId: options.elementRevision,
            prompt: readFileSync(resolve(options.file), "utf8"),
          }),
        }));
      } catch (error) {
        console.error(errorText("Error:"), error instanceof Error ? error.message : error);
        process.exitCode = 1;
      }
    });

  withProjectOption(
    taxonomy
      .command("list")
      .description("List project taxonomies")
      .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
  ).action(async (options) => {
    try {
      print(
        await request(
          options.url,
          "/taxonomies", { projectId: requireProjectId(options.project) },
        ),
      );
    } catch (error) {
      console.error(errorText("Error:"), error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  });

  withProjectOption(
    taxonomy
      .command("show")
      .description("Show taxonomy detail with exact ordered element revisions")
      .argument("<id>", "Taxonomy root database ID")
      .option("--revision <id>", "Exact taxonomy revision ID, ref, or number")
      .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
  ).action(async (id, options) => {
      try {
        const detailPath = options.revision
          ? `/taxonomies/${encodeURIComponent(id)}/detail?revisionId=${encodeURIComponent(options.revision)}`
          : `/taxonomies/${encodeURIComponent(id)}/detail`;
        print(
          await request(
            options.url,
            detailPath, { projectId: requireProjectId(options.project) },
          ),
        );
      } catch (error) {
        console.error(errorText("Error:"), error instanceof Error ? error.message : error);
        process.exitCode = 1;
      }
    });

  withProjectOption(
    taxonomy
      .command("create")
      .description("Create a user taxonomy with revision 1")
      .requiredOption("--name <name>", "Display name")
      .requiredOption("--file <yaml>", "Portable taxonomy YAML")
      .option("--description <text>", "Description")
      .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
  ).action(async (options) => {
    try {
      const body = {
        name: options.name,
        ...(options.description ? { description: options.description } : {}),
        sourceType: "user",
        content: contentFromFile(options.file),
      };
      print(
        await request(
          options.url,
          "/taxonomies",
          {
            projectId: requireProjectId(options.project),
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          },
        ),
      );
    } catch (error) {
      console.error(errorText("Error:"), error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  });

  withProjectOption(
    taxonomy
      .command("import")
      .description("Import taxonomy YAML and referenced element YAML")
      .requiredOption("--name <name>", "Display name")
      .requiredOption("--taxonomy <yaml>", "Taxonomy YAML path")
      .option(
        "--element <path=file>",
        "Map a manifest path to an element YAML file (repeatable)",
        (value, previous: string[]) => [...previous, value],
        [],
      )
      .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
  ).action(async (options) => {
    try {
      const elements = Object.fromEntries(
        (options.element as string[]).map((mapping) => {
          const separator = mapping.indexOf("=");
          if (separator <= 0) throw new Error(`Invalid --element mapping '${mapping}'`);
          return [
            mapping.slice(0, separator),
            readFileSync(resolve(mapping.slice(separator + 1)), "utf8"),
          ];
        }),
      );
      print(
        await request(
          options.url,
          "/taxonomies/import",
          {
            projectId: requireProjectId(options.project),
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: options.name,
              taxonomyYaml: readFileSync(resolve(options.taxonomy), "utf8"),
              elements,
            }),
          },
        ),
      );
    } catch (error) {
      console.error(errorText("Error:"), error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  });

  taxonomy
    .command("revisions")
    .description("List immutable revisions")
    .argument("<id>", "Taxonomy root database ID")
    .option("-u, --url <url>", "API base URL", getDefaultApiUrl())
    .action(async (id, options) => {
      try {
        print(
          await request(
            options.url,
            `/taxonomies/${encodeURIComponent(id)}/revisions`,
          ),
        );
      } catch (error) {
        console.error(errorText("Error:"), error instanceof Error ? error.message : error);
        process.exitCode = 1;
      }
    });

  taxonomy
    .command("revise")
    .description("Append an immutable user taxonomy revision")
    .argument("<id>", "Taxonomy root database ID")
    .requiredOption("--file <yaml>", "Portable taxonomy YAML")
    .option("-u, --url <url>", "API base URL", getDefaultApiUrl())
    .action(async (id, options) => {
      try {
        print(
          await request(
            options.url,
            `/taxonomies/${encodeURIComponent(id)}/revisions`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ content: contentFromFile(options.file) }),
            },
          ),
        );
      } catch (error) {
        console.error(errorText("Error:"), error instanceof Error ? error.message : error);
        process.exitCode = 1;
      }
    });

  withProjectOption(
    taxonomy
      .command("copy")
      .description("Copy an exact built-in revision to a user taxonomy")
      .argument("<revisionId>", "Built-in taxonomy revision database ID")
      .requiredOption("--name <name>", "New taxonomy name")
      .option("--id <businessId>", "Portable taxonomy business ID")
      .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
  ).action(async (revisionId, options) => {
    try {
      print(
        await request(
          options.url,
          `/taxonomy-revisions/${encodeURIComponent(revisionId)}/copy`,
          {
            projectId: requireProjectId(options.project),
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: options.name,
              ...(options.id ? { id: options.id } : {}),
            }),
          },
        ),
      );
    } catch (error) {
      console.error(errorText("Error:"), error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  });

  taxonomy
    .command("export")
    .description("Export an exact taxonomy revision as YAML")
    .argument("<revisionId>", "Taxonomy revision database ID")
    .requiredOption("-o, --output <path>", "Destination YAML file")
    .option("-u, --url <url>", "API base URL", getDefaultApiUrl())
    .action(async (revisionId, options) => {
      try {
        const response = await apiFetch(
          options.url, `/taxonomy-revisions/${encodeURIComponent(revisionId)}/export`,
        );
        if (!response.ok) throw await readApiError(response);
        writeFileSync(resolve(options.output), await response.text(), "utf8");
        console.log(successText(`Exported taxonomy revision to ${options.output}`));
      } catch (error) {
        console.error(errorText("Error:"), error instanceof Error ? error.message : error);
        process.exitCode = 1;
      }
    });

  for (const action of ["delete", "restore"] as const) {
    taxonomy
      .command(action)
      .description(`${action === "delete" ? "Soft-delete" : "Restore"} a user taxonomy`)
      .argument("<id>", "Taxonomy root database ID")
      .option("-u, --url <url>", "API base URL", getDefaultApiUrl())
      .action(async (id, options) => {
        try {
          const path =
            action === "delete"
              ? `/taxonomies/${encodeURIComponent(id)}`
              : `/taxonomies/${encodeURIComponent(id)}/restore`;
          const result = await request(options.url, path, {
            method: action === "delete" ? "DELETE" : "POST",
          });
          if (result !== undefined) print(result);
          else console.log(successText(`Taxonomy ${action}d.`));
        } catch (error) {
          console.error(errorText("Error:"), error instanceof Error ? error.message : error);
          process.exitCode = 1;
        }
      });
  }

  const element = taxonomy
    .command("element")
    .description("Manage taxonomy elements")
    .action(() => element.help());
  configureHelp(element);

  withProjectOption(
    element
      .command("list")
      .description("List project taxonomy elements")
      .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
  ).action(async (options) => {
    try {
      print(
        await request(
          options.url,
          "/taxonomy-elements", { projectId: requireProjectId(options.project) },
        ),
      );
    } catch (error) {
      console.error(errorText("Error:"), error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  });

  withProjectOption(
    element
      .command("create")
      .description("Create a user taxonomy element with revision 1")
      .requiredOption("--name <name>", "Display name")
      .requiredOption("--file <yaml>", "Portable element YAML")
      .option("-u, --url <url>", "API base URL", getDefaultApiUrl()),
  ).action(async (options) => {
    try {
      print(
        await request(
          options.url,
          "/taxonomy-elements",
          {
            projectId: requireProjectId(options.project),
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: options.name,
              sourceType: "user",
              content: contentFromFile(options.file),
            }),
          },
        ),
      );
    } catch (error) {
      console.error(errorText("Error:"), error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  });

  element
    .command("revisions")
    .description("List immutable taxonomy element revisions")
    .argument("<id>", "Element root database ID")
    .option("-u, --url <url>", "API base URL", getDefaultApiUrl())
    .action(async (id, options) => {
      try {
        print(
          await request(
            options.url,
            `/taxonomy-elements/${encodeURIComponent(id)}/revisions`,
          ),
        );
      } catch (error) {
        console.error(errorText("Error:"), error instanceof Error ? error.message : error);
        process.exitCode = 1;
      }
    });

  element
    .command("revise")
    .description("Append an immutable user element revision")
    .argument("<id>", "Element root database ID")
    .requiredOption("--file <yaml>", "Portable element YAML")
    .option("-u, --url <url>", "API base URL", getDefaultApiUrl())
    .action(async (id, options) => {
      try {
        print(
          await request(
            options.url,
            `/taxonomy-elements/${encodeURIComponent(id)}/revisions`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ content: contentFromFile(options.file) }),
            },
          ),
        );
      } catch (error) {
        console.error(errorText("Error:"), error instanceof Error ? error.message : error);
        process.exitCode = 1;
      }
    });
}
