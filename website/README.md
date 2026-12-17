# scope-doc

[![Built with Starlight](https://astro.badg.es/v2/built-with-starlight/tiny.svg)](https://starlight.astro.build)

End-user documentation site for **Scope**, built with
[Astro](https://astro.build) + [Starlight](https://starlight.astro.build)
and published to GitHub Pages.

The product and this documentation site live in
[microsoft/scope](https://github.com/microsoft/scope). Users and contributors
should start at the [official documentation website](https://microsoft.github.io/scope/).

The root README is a short introduction and entry point to the website.
Keep detailed setup, usage, and contribution guidance in
[src/content/docs/](src/content/docs/) and register new pages in the sidebar.
Local setup lives in
[getting-started/local-development.md](src/content/docs/getting-started/local-development.md);
development, contribution, and support guidance live under
[resources/](src/content/docs/resources/).

## Project structure

```
.
├── public/                          # static assets
├── src/
│   ├── assets/
│   ├── components/                  # Astro landing, interactive example, header, page title, site footer
│   │   ├── community/               # article/talk lists + landing teaser
│   │   └── contribute/              # contributor thanks (landing + page)
│   ├── content/
│   │   ├── docs/                    # all user-facing pages (.md / .mdx)
│   │   │   ├── introduction/
│   │   │   ├── getting-started/
│   │   │   ├── guides/
│   │   │   ├── reference/
│   │   │   ├── resources/
│   │   │   └── community/
│   │   ├── articles/                # one YAML per published article
│   │   └── talks/                   # one YAML per talk
│   ├── data/                        # dev-only contributor sample
│   ├── openapi/scope-openapi.json   # artifact generated from the API registry
│   ├── plugins/
│   │   ├── remark-base-path.mjs    # applies the deployment base to internal links
│   │   └── remark-http-snippets.mjs # turns ```http blocks into multi-language tabs
│   ├── scripts/
│   │   ├── analytics.ts            # consent-gated website-only 1DS analytics
│   │   ├── community-carousel.ts   # accessible, local article/talk rotation
│   │   ├── flow-demo.ts             # progressive-enhancement example controller
│   │   └── contributors*.ts         # contributor thanks: data helpers + custom element
│   ├── styles/landing.css           # shared brand tokens + scoped landing styles
│   └── content.config.ts
├── astro.config.mjs                 # sidebar, plugins, starlight-openapi config
├── AGENTS.md                        # conventions & guardrails for contributors / AI agents
├── package.json
└── tsconfig.json
```

Sidebar order is defined in `astro.config.mjs`, not by directory order.

The [favicon](public/favicon.svg) uses the Portal's pulse artwork from
[its default favicon](../apps/portal/public/favicon.svg), with the website
header's purple stroke in light and dark browser themes.

The [Project roadmap](src/content/docs/introduction/roadmap.mdx) lives under
Introduction in the sidebar. It separates implemented capabilities from the
next target milestone and undated future direction.
Keep its capability claims grounded in product source and its targets distinct
from delivery commitments. The homepage links to the roadmap from the hero's
supporting note, without duplicating roadmap content or adding a section.
Its custom [SVG overview](src/components/RoadmapOverview.astro) shares stage
content between horizontal and stacked layouts, uses the site's theme tokens,
and includes accessible descriptions of the milestones and feedback loop.
The stacked layout uses compact rows with the same content as the full-size
cards in the horizontal layout, centered at 88% width and capped at 22.5rem
to avoid oversized cards on narrow screens. The feedback arrow returns to
outcome measurement so each candidate starts another evaluation cycle.

The landing page places its Kubernetes infrastructure section before the
final Get started call to action in
[Home.astro](src/components/Home.astro), styled with Kubernetes blue
(`#326CE5`) accents on a light background in both site themes. Its
unmodified full-color logo is vendored from the
[CNCF Kubernetes artwork](https://github.com/cncf/artwork/tree/main/projects/kubernetes)
in [public/kubernetes-stacked-color.svg](public/kubernetes-stacked-color.svg).
Keep the official artwork intact rather than recreating or recoloring it.

The Kubernetes section's Host on Kubernetes link opens the
[Kubernetes self-hosting overview](src/content/docs/self-hosting/overview.md).
The infrastructure description and autoscaling tile both name KEDA.
The feature row starts with queue-driven scaling; its headline
opens the [Autoscaling with KEDA guide](src/content/docs/self-hosting/scaling.md).
The compact full-color [KEDA](https://keda.sh/) wordmark links to the
project site and sits directly on the light section background, without a
separate badge, keeping Kubernetes as the primary brand.
The three borderless feature tiles share an equal-height graphic area
above aligned headlines and descriptions. The KEDA wordmark, container
icon, and GitOps icon are vertically centered in that area; the tiles
stack on narrow screens.
The unmodified SVG is vendored from the
[CNCF KEDA artwork](https://github.com/cncf/artwork/tree/main/projects/keda)
in [public/keda-horizontal-color.svg](public/keda-horizontal-color.svg),
under the [CNCF artwork trademark policy](https://github.com/cncf/artwork/blob/main/LICENSE.md).

Mermaid diagrams in Markdown and MDX are rendered client-side by
`astro-mermaid`, which must remain before Starlight in the `integrations`
array. Automatic theme detection keeps diagrams legible when readers switch
between the light and dark site themes.

## Commands

Run these commands from `website/`. The site has its own
[package.json](package.json) and [pnpm-lock.yaml](pnpm-lock.yaml), separate
from the root pnpm workspace.

| Command                | Action                                                     |
| :--------------------- | :--------------------------------------------------------- |
| `pnpm install`         | Install dependencies                                       |
| `pnpm dev`             | Start dev server at the worktree's `DOC_PORT` (fallback: 4300) |
| `pnpm build`           | Build the production site to `./dist/`                     |
| `pnpm preview`         | Preview the production build locally                       |
| `pnpm test`            | Test site plugins with Node's built-in test runner          |
| `pnpm test:a11y`       | Build and check accessibility and privacy links in Chromium |
| `pnpm refresh:openapi` | Generate the OpenAPI snapshot from this monorepo's API |

## Authoring docs

- Use `.md` for plain Markdown, `.mdx` whenever the page contains JSX
  (e.g. Starlight `<Tabs>`).
- Write internal Markdown links and literal MDX `href`/`src` attributes
  relative to the site root, such as `/getting-started/access/`.
  [src/plugins/remark-base-path.mjs](src/plugins/remark-base-path.mjs)
  adds the configured base path at build time. Do not hard-code `/scope`
  in content. External URLs, relative links, fragments, and code examples
  are left unchanged.
- Link to `/reference/api/` for the generated API reference landing page.
  `/reference/api/operations/` has endpoint pages beneath it, but no index.
- Write HTTP examples as a single fenced ` ```http ` block — the
  custom remark plugin in
  [src/plugins/remark-http-snippets.mjs](src/plugins/remark-http-snippets.mjs)
  expands it into synced curl / JS fetch / Python / Go / Java / C#
  tabs at build time. Files containing such blocks must be `.mdx`.
- Per-endpoint REST API reference pages under `/reference/api/...`
  are auto-generated from `src/openapi/scope-openapi.json` by
  [`starlight-openapi`](https://starlight-openapi.vercel.app/) — do
  not edit them by hand.
- Run `pnpm refresh:openapi` from this directory after changing API
  routes or schemas. It runs `pnpm --filter api generate:openapi` from the
  repository root, using [apps/api/src/openapi/generate.ts](../apps/api/src/openapi/generate.ts)
  in this same `microsoft/scope` checkout. Install the root workspace
  dependencies first; the generator updates
  [src/openapi/scope-openapi.json](src/openapi/scope-openapi.json).

- To list a new article or talk on the Community page, add one YAML
  file under `src/content/articles/` or `src/content/talks/`. See
  "Articles & talks" in [AGENTS.md](AGENTS.md) for the fields. Articles
  and Talks have separate pages and sidebar entries; the former combined
  page redirects to Articles. For a published talk, download its thumbnail
  into `src/assets/talks/` and set `thumbnail` to its relative path in the
  YAML. Astro serves optimized thumbnails from the documentation site.

The homepage community section starts with the latest three articles and
the newest recorded talk, then rotates independently through groups of
three articles and individual recordings every 12 seconds. Articles slide
vertically and talks horizontally with a soft 500 ms transition; Previous
reverses the direction. If no recording is available, it shows the newest
upcoming talk instead. Pause/Play and
Previous/Next controls use up/down chevrons for articles and left/right
chevrons for talks. Icons have accessible names and hover tooltips, with
larger targets on touch devices. They appear only when JavaScript is
available and there is more than one group. Inactive slides reserve layout
space but are invisible, inert, and excluded from assistive technology.

Rotation pauses on mouse hover, outside the viewport, and while the
browser tab is hidden. Following links with the keyboard or using manual
navigation stops rotation until Play is selected. Controls also suspend
rotation while focused. Reduced-motion preferences disable autoplay;
visitors can still navigate manually or explicitly select Play, without
animated transitions. Changes to that preference cancel movement in progress.
Automatic changes do not move focus or trigger live announcements.
Without JavaScript, the initial articles, talk, and links to the full
pages remain available. Rotation uses no third-party widget, additional
tracking, or saved browser preference.

See [AGENTS.md](AGENTS.md) for conventions, the source-of-truth
policy (everything factual must be grounded in this checkout's source),
and where to look in the monorepo for any given topic.

## Deployment

Changes merged to `main` deploy to GitHub Pages via
[../.github/workflows/static.yml](../.github/workflows/static.yml).
The workflow builds from this `website/` directory (via a
`working-directory` default and `website/**` path filters). Both pull-request
and production builds use `SITE=https://microsoft.github.io` and
`BASE_PATH=/scope`, matching the public
[documentation URL](https://microsoft.github.io/scope/).
`actions/configure-pages` still configures deployment, but its reported
hostname and base path are not used to generate URLs: it can report an
isolated Pages hostname instead of the public project URL.

On `main`, the workflow packages `dist/` as `artifact.tar` and uploads it
with a SHA-pinned `actions/upload-artifact`. This preserves the Pages
artifact format without `actions/upload-pages-artifact`'s unpinned nested
action, which is rejected by the repository's action-pinning policy.
Pull requests build and test the site without uploading or deploying it.

Local development defaults to the site root (`/`). To reproduce the
public deployment locally, run these commands from `website/`:

```sh
pnpm test
SITE=https://microsoft.github.io BASE_PATH=/scope pnpm build
SITE=https://microsoft.github.io BASE_PATH=/scope pnpm preview
```


Open `/scope/` on the preview server. Keep `BASE_PATH` the same for the
build and preview so assets, navigation, and search use the same URLs.
Use the production preview to exercise Pagefind search; its index is
generated at build time.

Author Markdown links as `/getting-started/access/`, for example.
The base-path remark plugin prefixes Markdown links, reference
definitions, images, and literal MDX `href`/`src` attributes.
Astro components must construct internal URLs with
`import.meta.env.BASE_URL`. External URLs, protocol-relative URLs,
fragments, and relative links are left unchanged. The generated API
landing route is `/reference/api/`, not `/reference/api/operations/`.

## Experience design

The landing page is a product introduction and an entry point into the
documentation, not a replacement for the documentation reader.
Starlight retains search, theme selection, the mobile sidebar, the
table of contents, code examples, and previous/next navigation.

- **Visual language:** restrained indigo, neutral surfaces, readable
  system fonts, a dotted flow canvas, and shared light/dark tokens.
  Green and red communicate criterion outcomes, always with text.
- **Navigation:** a landing header with direct documentation and demo
  links, plus task-oriented guide groups: run experiments, design a
  benchmark, and connect tools. The footer's Learn group links to the
  [Kubernetes deployment guide](src/content/docs/self-hosting/deploy-helm.md).
  Existing document URLs are preserved.
- **Onboarding:** a concrete example before terminology, followed by
  separate Portal, CLI, and API entry points. Access requirements are
  explicit rather than promising instant access to a hosted service.
- **Motion:** limited to the silent showreel, the interactive
  example, and the contributor avatars (pop-in, hover tooltips), with
  pause controls and reduced-motion support. The logo and documentation
  chrome remain still.
- **Contribution:** a landing-page wall and full grid thank contributors with
  commits attributed on the default branch (`main`), loaded from GitHub's
  repository contributor statistics. Contributor links still open merged
  pull requests; see "Contributors" in `AGENTS.md`.

### Showreel

The supplied Scope showreel plays in a framed 16:9 player below the
hero calls to action, so the headline stays clean and the footage is
shown without an overlay. It comes in two cuts styled with the landing
tokens: a [dark video](public/scope-showreel-dark.mp4) and a
[light video](public/scope-showreel-light.mp4). Both show the same
scenes and are re-encoded as H.264 at half the original speed (30
seconds instead of 15), with the audio track removed and metadata moved
to the front for web playback. The player loops, is always muted, and
plays inline on mobile. A visually hidden caption describes the scenes.

The cut follows the active Starlight theme: the `data-theme` attribute
on `<html>`, which Starlight sets before first paint, including when it
resolves **Auto** from the system color scheme. The
[dark poster](public/scope-showreel-poster-dark.jpg) and
[light poster](public/scope-showreel-poster-light.jpg), taken from the
closing Scope title card, are exposed to CSS as base-aware custom
properties. The frame paints the active theme's poster, and the video
stays transparent over it until it has a frame. Neither the first paint
nor a theme change shows the other cut, and the browser only fetches the
poster it paints.

[showreel.ts](src/scripts/showreel.ts) keeps both video URLs in data
attributes and assigns the active theme's source only when playback
starts, when at least a quarter of the player is visible. A
keyboard-accessible button pauses or resumes it. Scrolling it below a
quarter visible or hiding the tab pauses playback; an explicit user
pause persists when returning. Selecting Play still starts a player that
is less than a quarter visible, and it keeps playing until it leaves the
viewport. The button overlays the bottom corner of the video, and moves
below it on narrow screens so it does not cover the footage. The
controls and frame use the landing tokens, so they stay readable over
either cut.

When the theme changes, a `MutationObserver` on `data-theme` swaps a
loaded player to the matching cut at the same position, keeping it
playing or paused. A paused player loads only the frame at that
position. A player that is off screen, or less than a quarter visible
and not started with Play, switches to the new poster at once and keeps
its current source until it is visible again. A player that has not
loaded yet only changes its poster.

Reduced-motion visitors see the poster for their theme without
downloading either video until they choose to play it. Without
JavaScript, the poster remains visible and the playback button stays
hidden. Blocked autoplay offers manual playback; media failures display
a status message and log the error. All media URLs use the configured
deployment base.

### Privacy and accessibility

The site-wide footer includes Microsoft's **Privacy & Cookies**,
**Your Privacy Choices** (with the privacy-options icon), and
**Consumer Health Privacy** links on landing, documentation, community,
and generated API pages. Privacy choices are always visible; the static
site does not infer a visitor's location.

Community videos use locally served thumbnails with labeled
**Watch on YouTube** links instead of embedded players. No YouTube-hosted
player, thumbnail, or script loads on page visit. Opening a video is an
explicit navigation to YouTube, with a new-tab hint for screen readers.
Inline event links remain underlined so they are not identified by color
alone.

#### Website analytics and consent

[Head.astro](src/components/Head.astro) preserves Starlight's default
metadata and loads [analytics.ts](src/scripts/analytics.ts) on every page,
including generated API reference pages. The integration runs only in
production on `https://microsoft.github.io` within the configured
`BASE_URL`. By default, development, local production previews, and other
hosts make no consent or analytics requests.

To review the real WCP banner locally, run from `website/`:

```sh
PUBLIC_CONSENT_PREVIEW=true pnpm dev --host 127.0.0.1
```

This development-only option enables the banner and **Manage cookies**
control, but never loads or initializes 1DS, even after accepting
Analytics. Production builds ignore the preview option. WCP uses your
local browser's consent choices; use **Manage cookies** to review them
again after dismissing the banner.

Microsoft WCP provides worldwide opt-in consent and a **Manage cookies**
footer control. The consent placeholder follows the skip link at the top
of the body, keeping that link first in keyboard order. The banner sits
above the fixed site header and follows Starlight's theme. Its measured
height updates Starlight's navigation offsets as it wraps, resizes, or
disappears, keeping the header, mobile menu, sidebars, and page content
clear of the banner.

The 1DS CDN script is requested only after explicit Analytics consent;
implicit/non-required consent, Global Privacy Control, and Do Not Track
do not enable analytics. Script or initialization failures log an error
and leave documentation usable with analytics disabled.

The configuration follows the supplied MarTech 1DS getting-started guide:
the `ms.analytics-web-3.min.js` CDN, the `scope` tenant's public
browser-ingestion identifier, a 50-event in-memory limit, `PROD`
environment, and automatic page, load, unload, click, scroll, resize, and
JavaScript-error capture. The tenant token is not an authentication
credential. The SDK's cookie manager is disabled, and page-URL query
strings and fragments are excluded. Changing consent while the SDK loads
cannot initialize it after withdrawal. Withdrawal pauses transmission
channels before unloading, and telemetry initializers reject events
without current consent. The SDK owns ingestion retries; the site does
not add another retry layer.

Each SDK instance receives `propertyConfiguration.userConsented` from the
same current WCP Analytics consent gate before initialization, including
stored consent on subsequent page visits and reinitialization after
renewed consent. Delaying SDK initialization alone does not set
`ext.web.userConsent`. In SDK 3.2.18, omitting this property with the SDK's
cookie manager disabled produces `userConsent: false` even after accepting
WCP. The `cookieEnabled` field describes browser cookie capability, not
Analytics consent; enabling analytics cookies is not the fix.

Keep the registered `scope` App ID and existing browser-ingestion
identifier unchanged. After deployment, an opted-in `Ms.Web.PageView`
should retain `iKey: "o:d73f4c6d7bfd4f54ab769e2baaf3156b"` and
`ext.app.env: "PROD"`, with `ext.web.userConsent: true`. A successful
collector response confirms delivery, not visibility in Customer Journey
Analytics (CJA). Downstream processing and data-view configuration must
be checked separately in CJA.

This is not Scope application telemetry and does not modify the Portal,
CLI, API, or workers. The
[data-collection notice](src/content/docs/resources/data-collection.md)
describes website analytics separately from deployment data and links
GDPR, UK GDPR/PECR, CCPA/CPRA, LGPD, PIPEDA, Australian, and Japanese
privacy-law resources. These controls do not certify legal compliance;
retain the appropriate review of data handling, retention, transfers,
and applicable regional obligations.

Install the test browser once, then run the regression suite:

```sh
pnpm exec playwright install chromium
pnpm test:a11y
```

On Linux, use `pnpm exec playwright install --with-deps chromium` to
install the browser's system dependencies as well. The suite builds
with the production `/scope` base, starts an isolated preview server,
and runs axe checks in light/dark themes at 1280px and 320px widths.
It covers the landing page, expanded demo disclosures and results,
representative documentation, community and API pages, privacy links,
landmarks, horizontal reflow, keyboard navigation, reduced motion,
and absence of third-party requests on local previews. Published-origin
analytics checks mock the Microsoft scripts to cover opt-in, withdrawal,
stored consent, explicit SDK consent metadata, blocked scripts, privacy
signals, loading races, and responsive top-banner placement without
sending real analytics. CI runs the same browser suite against its
existing production build before deployment.

Automated checks do not certify full accessibility or policy
compliance. Retain manual keyboard, screen-reader, zoom, and
Accessibility Insights reviews, and review the internal
[Website Management Center requirements](https://aka.ms/wmc)
with an authenticated Microsoft account before compliance sign-off.

### Interactive example

[FlowDemo.astro](src/components/FlowDemo.astro) renders the full diagram
and an initial task prompt as static HTML.
[flow-demo.ts](src/scripts/flow-demo.ts) progressively enhances it using
a custom element. It makes no network requests and adds no framework
or animation-library dependencies.

One task-board example illustrates task submission, a base profile with
two alternate profiles, evaluation gates, and per-criterion evidence.
There is no scenario picker: the task and criteria stay fixed throughout
the walkthrough. Outcomes, token counts, and durations are labeled as
simulations, not measurements or agent rankings.

The heading and navigation use **Interactive example**, with a neutral
**Mock data** badge and **No agents run here** explanation at the top.
There is no glowing status indicator, and profile cards say **Example
profile**, not "Ready", "Working", or "Complete". Playback controls
explicitly describe an animation, not an agent execution.

The single example is shared by the static diagram and the controller.
The diagram's result bars reflect each profile's passed-gate count, and
the results table uses the same fixture. There is no scenario-switching
state or change-summary panel.

The availability strip identifies GitHub Copilot and Claude Code as
**Supported today**, OpenAI Codex and OpenCode as **Planned**, and Cursor
as **Not integrated**. Planned agents have no promised release date and
do not appear in the simulated executions.

[sample-agents.ts](src/scripts/sample-agents.ts) separates availability
from the fictional profiles. The base uses Copilot, Var 1 adds a task
skill with the same agent and model, and Var 2 changes the agent and
model to Claude Code. All use the same task and criteria. Connector
branches and profile counts derive from this shared profile list.

The judge step distinguishes **gates** from the reusable **criteria
library**. Requirements, Build, and Test are sequential gates. An
optional **Explore the criteria graph** disclosure shows the graph
inside each gate, including two independent checks that depend on
"Tests execute". The graph is collapsed by default to keep the
homepage introduction approachable.

[flow-demo-data.ts](src/scripts/flow-demo-data.ts) owns the invented
fixtures and derives consistent gate and criterion outcomes: failing
a gate skips later gates, while failing a criterion skips its
descendants, not its siblings. The results table compares each
variation with the base, showing gates passed, input/output and total
tokens, elapsed run duration, and signed token/time differences.
Duration describes the fictional run, not the animation. Lower usage
or shorter duration is not presented as a win when the run failed.
Per-criterion outcomes remain available in a separate disclosure.

Playback runs once when the example enters view. Users can pause,
reset, replay, or inspect any step with a button.
Leaving the viewport or hiding the tab stops playback. Reduced-motion
users get manual **Next step** controls and no animated connectors.
Without JavaScript, the static diagram and explanation remain visible,
and nonfunctional playback controls stay hidden.

The example data tests use the monorepo's existing Vitest runner.
After installing root and website dependencies, run from the repo root:

```sh
pnpm exec vitest run --config website/vitest.config.ts
```

The website has its own test configuration because its standalone
Astro dependencies are not part of the root pnpm workspace install.

### Review findings and recommendations

The September 2026 review covered all 29 handwritten pages, navigation
into the generated API reference, onboarding, landing design, motion,
themes, responsive layout, and GitHub Pages paths. It was a UX and
documentation review, not an endpoint-by-endpoint API correctness audit.

| Finding in the previous site | Change |
| --- | --- |
| Abstract hero and repetitive feature sections made the value hard to grasp. | Concrete product framing, an explorable example, and three evidence-focused cards. |
| Static agent scores looked like real comparative claims and did not explain the flow. | Clearly fictional scenarios with inspectable stages and dependency-aware outcomes. |
| A flat list of 14 guides mixed onboarding, configuration, and advanced integrations. | Task-oriented groups with advanced sections collapsed initially. |
| Hard-coded root links escaped a GitHub Pages project base. | Base-aware Astro links, a Markdown/MDX transform, and project-path PR builds. |
| Seven API-reference links pointed to a nonexistent operations index. | Links now target the generated API landing page. |
| The custom hero hid Starlight's skip-link destination. | One visible heading with the native `_top` anchor and a homepage-only title override. |
| The glossary described an optional DAG and included copy errors. | DAG-only terminology, corrected prose, and capability cross-links. |
| The custom install-directory example set the variable on the downloader, not the installer. | Apply `SCOPE_INSTALL_DIR` to the receiving `bash` process. |

Recommended content follow-ups:

- Reconcile the VS Code capability matrix with the documented worker
  ID policy. The introduction and reference currently describe three
  agents, while the worker ID list names only two. The landing's
  supported-agent strip names only the two documented ACP workers;
  the interactive example separates them from planned or unavailable
  integrations and runs fictional profiles of supported agents only.
- Walk the first-run guide against a current deployment, then add
  maintained screenshots. Its claims about preseeded catalogs, model
  availability, and UI labels should not be assumed for every deployment.
- CLI releases now come from the public `microsoft/scope` repository.
  Onboarding uses the canonical root installer; the website installer
  is a compatibility entry point that downloads and runs that same
  script. Public installation needs Node.js and curl, not GitHub
  authentication. Deployment/API access requirements remain separate.
- Add a real, reproducible sample-results walkthrough when an approved
  dataset is available. Keep real evidence separate from the example.

## Learn more

- [Astro docs](https://docs.astro.build)
- [Starlight docs](https://starlight.astro.build/)
- [starlight-openapi](https://starlight-openapi.vercel.app/)
