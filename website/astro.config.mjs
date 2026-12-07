// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import mermaid from 'astro-mermaid';
import starlightOpenAPI, { openAPISidebarGroups } from 'starlight-openapi';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import remarkGfm from 'remark-gfm';
import remarkBasePath from './src/plugins/remark-base-path.mjs';
import remarkHttpSnippets from './src/plugins/remark-http-snippets.mjs';
import rehypeTaxonomeFocus from './src/plugins/rehype-taxonome-focus.mjs';

// https://astro.build/config
// `site` and `base` are driven by the GitHub Pages deployment URL in CI
// (set explicitly in the deployment workflow), with safe defaults
// for local development.
//
// `DOC_PORT` is read from the `.env` file that `worktree-env` writes to
// the git repo root (so each worktree binds to a unique dev/preview
// port). This site lives in a `website/` subdirectory, so we resolve the
// repo root explicitly rather than assuming `.env` sits next to
// `astro.config.mjs`. We parse `.env` directly rather than relying on
// `${DOC_PORT}` shell substitution in package.json, because that would
// expand before `worktree-env` runs.
function repoRoot() {
	try {
		return execSync('git rev-parse --show-toplevel', {
			encoding: 'utf8',
		}).trim();
	} catch {
		return process.cwd();
	}
}
function readDotEnv(name) {
	if (process.env[name]) return process.env[name];
	// Prefer a local `.env` (standalone repo) and fall back to the repo
	// root `.env` (when nested under scope-core's `website/`).
	for (const dir of [process.cwd(), repoRoot()]) {
		try {
			const content = readFileSync(join(dir, '.env'), 'utf8');
			const match = content.match(new RegExp(`^${name}=(.*)$`, 'm'));
			if (match) return match[1].trim();
		} catch {
			// ignore missing/unreadable .env and try the next location
		}
	}
	return undefined;
}
const docPort = Number(readDotEnv('DOC_PORT')) || 4300;
const base = process.env.BASE_PATH || '/';

export default defineConfig({
	site: process.env.SITE || `http://localhost:${docPort}`,
	base,
	output: 'static',
	server: { port: docPort },
	vite: {
		// Prerender bundles relocate import.meta.url; pin read-only source panels to this checkout.
		define: {
			__SCOPE_DOCS_SOURCE_ROOT__: JSON.stringify(fileURLToPath(new URL('../', import.meta.url))),
		},
	},
	markdown: {
		// remarkGfm is listed explicitly because Astro applies its built-in GFM
		// support to .md only. MDX inherits `remarkPlugins` but not that built-in,
		// so without this every table in a .mdx page renders as literal pipe
		// characters. Splitting content between the two extensions is not an
		// option here: the HTTP snippet plugin below emits JSX, which only .mdx
		// renders, and several guides need both tables and snippets.
		remarkPlugins: [remarkGfm, [remarkBasePath, { base }], remarkHttpSnippets],
		rehypePlugins: [rehypeTaxonomeFocus],
	},
	integrations: [
		mermaid({
			autoTheme: true,
			enableLog: false,
		}),
		starlight({
			title: 'Scope',
			logo: {
				light: './src/assets/scope-logo-light.svg',
				dark: './src/assets/scope-logo-dark.svg',
				alt: 'Scope',
			},
			customCss: ['./src/styles/landing.css'],
			components: {
				Head: './src/components/Head.astro',
				SiteTitle: './src/components/SiteTitle.astro',
				Header: './src/components/Header.astro',
				PageTitle: './src/components/PageTitle.astro',
				TwoColumnContent: './src/components/TwoColumnContent.astro',
			},
			social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/microsoft/scope' }],
			plugins: [
				starlightOpenAPI([
					{
						base: 'reference/api',
						label: 'REST API reference',
						schema: './src/openapi/scope-openapi.json',
					},
				]),
			],
			sidebar: [
				{
					label: 'Introduction',
					items: [
						{ label: 'What is Scope?', slug: 'introduction/what-is-scope' },
						{ label: 'Concepts', slug: 'introduction/concepts' },
					],
				},
				{
					label: 'Community',
					items: [
						{ label: 'Articles & talks', slug: 'community/articles-and-talks' },
						{ label: 'Contributors', slug: 'community/contribute' },
					],
				},
				{
					label: 'Getting Started',
					items: [
						{ label: 'Access', slug: 'getting-started/access' },
						{ label: 'Local development', slug: 'getting-started/local-development' },
						{ label: 'Install the CLI', slug: 'getting-started/install-cli' },
						{ label: 'Your first run', slug: 'getting-started/first-run' },
					],
				},
				{
					label: 'Guides',
					items: [
						{
							label: 'Run experiments',
							items: [
								{ label: 'Submit from the Portal', slug: 'guides/submitting-requests-portal' },
								{ label: 'Submit from the CLI', slug: 'guides/submitting-requests-cli' },
								{ label: 'Submit through the API', slug: 'guides/submitting-requests-api' },
								{ label: 'Create Experiments', slug: 'guides/creating-experiments' },
								{ label: 'Migrate to Experiments', slug: 'guides/migrating-to-experiments' },
								{ label: 'Prioritize & pause', slug: 'guides/prioritizing-requests' },
								{ label: 'Analyze trajectories with Taxonome', slug: 'guides/taxonome' },
							],
						},
						{
							label: 'Design your benchmark',
							collapsed: true,
							items: [
								{ label: 'Create your own taxonomy', slug: 'guides/create-taxonomy' },
								{ label: 'Task prompts', slug: 'guides/managing-task-prompts' },
								{ label: 'Codebases', slug: 'guides/managing-codebases' },
								{ label: 'Evaluation criteria', slug: 'guides/defining-criteria' },
								{ label: 'Agent profiles', slug: 'guides/defining-profiles' },
								{ label: 'Prompt features', slug: 'guides/prompt-features' },
								{ label: 'Choose a coding agent', slug: 'guides/choosing-a-coding-agent' },
								{ label: 'Software stacks', slug: 'guides/software-stacks' },
							],
						},
						{
							label: 'Connect tools & skills',
							collapsed: true,
							items: [
								{ label: 'Import MCP servers', slug: 'guides/importing-mcp-servers' },
								{ label: 'Provision resources', slug: 'guides/provisioning-resources' },
								{ label: 'Import skills', slug: 'guides/importing-skills' },
								{ label: 'Import VS Code extensions', slug: 'guides/importing-extensions' },
								{ label: 'Use tools, skills & extensions', slug: 'guides/mcp-skills-extensions' },
							],
						},
						{
							label: 'Admin',
							collapsed: true,
							items: [
								{ label: 'Manage provider credentials', slug: 'guides/managing-credentials' },
							],
						},
					],
				},
				{
					label: 'Kubernetes self-hosting',
					collapsed: true,
					items: [
						{ label: 'Overview', slug: 'self-hosting/overview' },
						{ label: 'Provision Azure infrastructure', slug: 'self-hosting/provision-aks' },
						{ label: 'Deploy with Helm', slug: 'self-hosting/deploy-helm' },
						{ label: 'Autoscaling with KEDA', slug: 'self-hosting/scaling' },
						{ label: 'Configuration', slug: 'self-hosting/configuration' },
						{ label: 'Operations', slug: 'self-hosting/operations' },
					],
				},
				{
					label: 'Reference',
					collapsed: true,
					items: [
						{ label: 'REST API overview', slug: 'reference/rest-api' },
						{ label: 'Profile schema', slug: 'reference/profile-schema' },
						{ label: 'Criteria schema', slug: 'reference/criteria-schema' },
						{ label: 'Prompt feature schema', slug: 'reference/prompt-feature-schema' },
						{ label: 'Coding agents & capabilities', slug: 'reference/workers' },
						{
							label: 'Taxonome',
							items: [
								{ label: 'CLI commands', slug: 'reference/taxonome-cli' },
								{ label: 'Taxonomy and result format', slug: 'reference/taxonome-taxonomy' },
								{ label: 'ATIF Scope extension schemas', slug: 'reference/taxonome-atif-scope' },
								{ label: 'Default taxonomy and elements', slug: 'reference/taxonome-elements' },
								{ label: 'Default handlers and plugin contract', slug: 'reference/taxonome-handlers' },
							],
						},
					],
				},
				...openAPISidebarGroups,
				{
					label: 'Contributing',
					items: [
						{ label: 'Contributor guide', slug: 'resources/contributing' },
						{ label: 'Development guide', slug: 'resources/development' },
					],
				},
				{
					label: 'Resources',
					collapsed: true,
					items: [
						{ label: 'Support and security', slug: 'resources/support' },
						{ label: 'FAQ', slug: 'resources/faq' },
						{ label: 'Data collection and privacy', slug: 'resources/data-collection' },
						{ label: 'Troubleshooting', slug: 'resources/troubleshooting' },
						{ label: 'Glossary', slug: 'resources/glossary' },
					],
				},
			],
		}),
	],
});
