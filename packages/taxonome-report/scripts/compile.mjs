// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const framework = new URL("./dist/", `file://${require.resolve("@observablehq/framework/package.json")}`);
const { createMarkdownIt, parseMarkdown } = await import(new URL("markdown.js", framework));
const { transpileJavaScript } = await import(new URL("javascript/transpile.js", framework));
const report = new URL("../../../apps/taxonome/report/", import.meta.url);
const output = new URL("../dist/", import.meta.url);
await mkdir(output, { recursive: true });

// Only repository-owned Markdown is compiled; report artifacts are never executable input.
const markdown = await readFile(new URL("index.md", report), "utf8");
const parsed = parseMarkdown(markdown, { path: "/index", md: createMarkdownIt() });
assert.equal(parsed.code.length, 2, "Trusted report template changed: review its embedding contract");
const imports = new Map([["./report-ui.js", "./renderer.js"], ["./vega.js", "./vega.js"]]);
const attachments = new Set(["./report.json", "./presentation.json"]);
const cells = parsed.code.map(cell => {
  assert.equal(cell.mode, "block", "Only trusted Observable block cells are supported");
  for (const file of cell.node.files) {
    assert.ok(attachments.has(file.name) && file.method === "json", `Unsupported report attachment ${file.name}`);
  }
  return transpileJavaScript(cell.node, {
    id: cell.id, path: "/index", mode: cell.mode,
    resolveImport(name) {
      assert.ok(imports.has(name), `Unsupported trusted report import ${name}`);
      return imports.get(name);
    },
  });
});
await writeFile(new URL("template.js", output), `export function define(define) {\n${cells.join("\n")}\n}\n`);

// Keep the same renderer and aggregation helpers as standalone builds, without CLI/Node imports.
await build({
  entryPoints: [fileURLToPath(new URL("report-ui.js", report))],
  conditions: ["source"],
  // The trusted CLI source wrappers need this package's dependencies even when the CLI is not installed.
  nodePaths: [fileURLToPath(new URL("../node_modules/", import.meta.url))],
  outfile: fileURLToPath(new URL("renderer.js", output)), bundle: true, platform: "browser", format: "esm",
  plugins: [{
    name: "shared-report-projection",
    setup(builder) {
      builder.onResolve({ filter: /^\.\/comparison\.js$/ }, () => ({
        path: fileURLToPath(new URL("../../../apps/taxonome/src/report-aggregation.ts", import.meta.url)),
      }));
    },
  }],
});
await build({ entryPoints: [require.resolve("vega")], outfile: fileURLToPath(new URL("vega.js", output)),
  bundle: true, platform: "browser", format: "esm" });
const css = await build({ entryPoints: [fileURLToPath(new URL("theme.css", report))],
  bundle: true, write: false, loader: { ".css": "css" } });
assert.equal(css.outputFiles.length, 1);
const shadowStyles = css.outputFiles[0].text
  .replaceAll(":root", ":host")
  .replace(/html\[data-theme=(?:"dark"|dark)\]/g, ':host([data-theme="dark"])')
  .replace(/(^|,\s*)\.dark(?=\s*[,{])/gm, '$1:host([data-theme="dark"])')
  .replace(/^body(?=\s*[{,])/gm, ":host")
  .replaceAll("#observablehq-center", ".taxonome-embedded-root");
await writeFile(new URL("styles.js", output),
  `export default ${JSON.stringify(`:host { display:block; min-width:0; }\n${shadowStyles}`)};\n`);

// The API/CLI exporter embeds this build-time bundle; no compiler or CDN is needed at runtime.
await build({
  entryPoints: [fileURLToPath(new URL("../src/offline-browser.ts", import.meta.url))],
  outfile: fileURLToPath(new URL("offline-bundle.js", output)),
  bundle: true, platform: "browser", format: "iife", minify: true, target: ["es2022"],
  plugins: [{
    name: "compiled-report-modules",
    setup(builder) {
      builder.onResolve({ filter: /^\.\/(template|renderer|styles)\.js$/ }, args => {
        if (!args.importer.endsWith("/src/index.ts")) return;
        return { path: fileURLToPath(new URL(args.path, output)) };
      });
    },
  }],
});
