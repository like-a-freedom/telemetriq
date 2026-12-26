# Telemetriq — Sports Telemetry Overlay 🏃‍♂️📊

[![License](https://img.shields.io/badge/license-MIT-blue)](#)
[![Build Status](https://img.shields.io/badge/build-passing-brightgreen)](#)
[![Tests](https://img.shields.io/badge/tests-vitest%20%E2%9C%85-blue)](#)
[![E2E](https://img.shields.io/badge/e2e-playwright-orange)](#)

Telemetriq is a web application for visualizing sports telemetry (GPX and other formats) on top of video — with customizable overlay templates and export capabilities.

## Demo / Screenshots

Click any image to open the full-size original.

<p align="center">
  <a href="assets/example_01.jpeg"><img src="assets/example_01.jpeg" width="48%" alt="Preview and sync screen with a runner and Horizon telemetry overlay"></a>
  <a href="assets/example_02.jpeg"><img src="assets/example_02.jpeg" width="48%" alt="Preview and sync screen with a Trail Run telemetry overlay"></a>
  <br>
  <a href="assets/example_03.jpeg"><img src="assets/example_03.jpeg" width="48%" alt="Arc Gauge telemetry overlay preview"></a>
  <a href="assets/example_04.jpeg"><img src="assets/example_04.jpeg" width="48%" alt="Editorial telemetry overlay preview"></a>
</p>

---

## Table of contents
1. [Quick start](#quick-start)
2. [Demo / Screenshots](#demo--screenshots)
3. [Features](#features)
4. [Run & Build](#run--build)
5. [Tests](#tests)
6. [Docker / dev‑compose](#docker--dev-compose)
7. [GitHub Pages](#github-pages)
8. [Architecture & stack](#architecture--stack)
9. [Environment variables](#environment-variables)
10. [Contributing](#contributing)
11. [FAQ](#faq)
12. [License](#license)

---

## Quick start
Requirements:
- Bun (recommended for all JS/TS commands)
- Docker (optional)

Clone and run locally:

```bash
git clone <repo-url>
cd telemetriq/frontend
bun install
bun run dev      # dev server (Vite) — http://localhost:5173
```

Import a GPX file + video via the UI → choose an overlay template → Export.

## Features ✨
- WebGPU overlay rendering (with Canvas 2D fallback)
- GPX telemetry support
- Video export via browser `@ffmpeg/ffmpeg` (WebAssembly)
- Template-driven, customizable overlay layouts
- Responsive telemetry metrics with sparse-gap handling and isolated spike filtering
- Unit + E2E tests (Vitest + Playwright)

## Value proposition & use cases

Telemetriq helps athletes, coaches and content creators quickly extract actionable insights from training sessions and turn them into clear, telemetry‑overlaid videos. The app saves time on annotation and preparation, improves feedback quality, and simplifies production of instructional or promotional material.

Who benefits:
- Athletes who want to analyze workouts and track progress
- Coaches who need to mark segments and provide visual feedback quickly
- Content creators and marketers producing clips with telemetry (speed, distance, elevation, etc.)

Example use cases:
- Workout analysis: upload GPX + video, align metrics with the timeline, and find sections with speed drops or heart‑rate spikes — focus your coaching and save analysis time.
- Coaching feedback: mark key intervals and export videos with visual cues for athletes — clearer guidance and faster improvement.
- Content creation: auto‑generate short clips and infographics for social media or training materials — reduce prep time and increase engagement.
- Export & reporting: export videos and metadata for analytics, publishing, or archival — easy integration into workflows.

---

## Run & Build 🔧
All JS/TS commands use `bun` (see `frontend/package.json`).

- Dev: `bun run dev`
- Build: `bun run build`
- Preview production build: `bun run preview`
- Lint: `bun run lint`
- Fix lint issues: `bun run lint:fix`

### Notable scripts
- `bun run fetch-ffmpeg-core` — download and verify the pinned FFmpeg core used by the Pages build
- `bun run test:performance` — run video-processing performance tests (Vitest)

---

## Tests 🧪
- Unit: `bun run test` (Vitest)
- Watch: `bun run test:watch`
- Coverage: `bun run test:coverage`
- E2E: `bun run test:e2e` (Playwright)

Telemetry regressions should cover:

- exact-second and in-between-frame lookups
- pauses and auto-pause windows
- isolated spikes vs. sustained pace/speed changes
- sparse GPX gaps and missing samples
- preview/export parity for rendered overlays
- auto-sync edge cases: weak GPS matches, looped tracks, outside-range fallbacks, and real metadata-driven warning states

E2E requires Playwright browsers installed — run `npx playwright install` if needed.

---

## Docker / dev‑compose 🐳
The dev compose brings up the frontend with volume mounting (port 5173):

```bash
docker-compose -f docker-compose.dev.yaml up --build
```

CI also builds and publishes a production Docker image to GitHub Container Registry (GHCR) for the `like-a-freedom/telemetriq` repository. Example pull commands:

```bash
docker pull ghcr.io/like-a-freedom/telemetriq:latest
# or pinned to commit
docker pull ghcr.io/like-a-freedom/telemetriq:<commit-sha>
```

---

## GitHub Pages
The `Deploy GitHub Pages` workflow validates pull requests targeting `master` with a production build and browser checks. After the existing CI workflow succeeds for a push to `master`, it deploys that same tested artifact to `https://like-a-freedom.github.io/telemetriq/`. It can also be started manually from the default branch.

Before the first deploy, set **Settings → Pages → Build and deployment → Source** to **GitHub Actions**. The Pages build uses hash-based client routing and a repository path prefix, so refreshes and deep links stay within the project site. It bundles a checksum-verified, pinned single-thread FFmpeg core because Pages cannot set the cross-origin isolation headers used by the container deployment.

To run the same production checks locally after `bun run build` with the Pages environment (`VITE_BASE_PATH=/telemetriq/`, `VITE_ROUTER_MODE=hash`, `PAGES_BUILD=true`, and `VITE_SITE_URL=https://like-a-freedom.github.io`), run `PAGES_BASE_PATH=/telemetriq/ VITE_SITE_URL=https://like-a-freedom.github.io RUN_REAL_PROCESSING=1 bun run test:e2e:pages`.

---

## Architecture & stack 🔭
- UI: Vue 3 + Pinia
- Bundler: Vite (commands executed with Bun)
- Tests: Vitest (unit), Playwright (e2e)
- Media: `@ffmpeg/ffmpeg` (WebAssembly) for video export
- Code layout: `frontend/src` for UI, `modules/` for telemetry processing

### Browser agent tools (WebMCP)

Telemetriq implements the [WebMCP design](docs/superpowers/specs/2026-12-26-webmcp-design.md) behind a build-time release flag. The flag is off in ordinary builds. When enabled, a compatible user agent visiting the page can discover seven page tools to inspect the project, supply video and GPX files through the normal file inputs, configure the preview overlay and sync, start or cancel the browser-side export, and obtain a link to the finished MP4. All media processing stays in the browser; there is no server and no separate MCP service.

Enable it for a build:

- GitHub Pages: set the repository variable `VITE_WEBMCP=true` (**Settings → Secrets and variables → Actions → Variables**). Leave it unset or `false` in ordinary builds.
- Docker / Compose: pass `VITE_WEBMCP=true` as a build argument (for example `VITE_WEBMCP=true docker compose -f docker-compose.yaml up --build -d`). A runtime Caddy environment change cannot enable it because the flag is compiled into the bundle.
- Local build: `VITE_WEBMCP=true VITE_BASE_PATH=/ bun run build`.

Verified in this change:

- Playwright Chromium 161.0.8219.4 with `--enable-blink-features=WebMCP`, on both the root build and the `/telemetriq/` hash build: seven tools are discovered; real upload, preview configuration (Horizon, heart rate + distance, offset 0), render, duplicate-safe start replay, cancellation, download and MP4 inspection (AVC 640×360, 3 s, AAC) pass. A frame at 1 s matches an identical UI-only export in the same browser and differs from the original in the overlay region.
  Run after an enabled build: `PAGES_BASE_PATH=/ bun run test:e2e --config=playwright.webmcp.config.ts`.
- agent-browser 0.45.1 with its managed Chrome 156.0.8078.47 against the enabled local static build: `webmcp list` discovers seven tools; upload, `inspect_project`, `open_preview`, `configure_preview`, `start_export`, `prepare_download` and `download` complete in one session and save a verified AVC 640×360, 3 s, AAC MP4 whose byte count matches the `prepare_download` receipt.
- Disabled build (`VITE_WEBMCP=false`): no page tools are registered.
- Not yet verified: an HTTPS release candidate, and natural-language tasks in ChatGPT desktop Site tools or Opera Page tools.

The full local gate record and remaining host procedure are in [the release evidence](docs/superpowers/evidence/2026-12-26-webmcp-release-gates.md).

What users and operators should expect when enabled:

- A supported host opens Telemetriq, uses its own permissions to populate the inputs labelled **Video file** and **GPX track**, and returns the saved video or reports that it is ready to save. Host prompts and denials always apply; a host without file-selection or download authority can only assist the manual flow.
- Tool results are bounded project state: file status, template IDs, enabled/present/missing metric IDs, sync status, job progress and a job-bound download selector. Raw GPS coordinates, filenames, file bytes, absolute activity times, athlete weight and raw error text are not returned. No new network requests or telemetry are introduced.
- Agent actions are visible in the same UI and consume the same CPU and battery. The manual **Cancel** control remains usable, and external cancellation returns the user to the preview with their edits intact.
- Compatibility depends on the host browser and agent: the live document must expose WebMCP and the host must grant file import and downloads. A normal browser without a compatible agent keeps the unchanged manual workflow.

### Adding overlay templates

Overlay templates are now wired through a single central registry, so onboarding a new template is intentionally boring:

1. Create a module in `frontend/src/modules/templates/`, preferably using `defineTemplate(...)`.
2. Register the exported template once in `frontend/src/modules/templates/registry.ts`.
3. If the template uses an existing `layoutMode`, it immediately becomes available in selector UI, config lookup, capabilities, and preview flows.
4. If the template introduces a brand-new visual algorithm, also add the renderer implementation in `frontend/src/modules/layouts/extendedLayouts.ts`.

Minimal authoring example:

```ts
import { defineTemplate } from './types';

export const myTemplate = defineTemplate({
  id: 'my-template',
  metadata: {
    name: 'My Template',
    description: 'Compact bottom telemetry strip',
    previewColors: { bg: '#000000', accent: '#ffffff', text: '#ffffff' },
  },
  config: {
    layoutMode: 'box',
    position: 'bottom-left',
    backgroundOpacity: 0.7,
    fontSizePercent: 2,
    showHr: true,
    showPace: true,
    showDistance: true,
    showTime: true,
    fontFamily: 'Inter, sans-serif',
    textColor: '#FFFFFF',
    backgroundColor: '#000000',
    borderWidth: 0,
    borderColor: 'transparent',
    cornerRadius: 4,
    textShadow: false,
    textShadowColor: '#000000',
    textShadowBlur: 0,
    lineSpacing: 1.2,
    layout: 'horizontal',
    iconStyle: 'none',
    gradientBackground: false,
    gradientStartColor: '#000000',
    gradientEndColor: '#000000',
    labelStyle: 'uppercase',
    valueFontWeight: 'bold',
    valueSizeMultiplier: 1.2,
    labelSizeMultiplier: 0.4,
    labelLetterSpacing: 0.12,
    accentColor: '#ffffff',
  },
});
```

Then add one registration entry in `frontend/src/modules/templates/registry.ts` and cover it with focused tests.

### Telemetry timing & smoothing

Telemetriq intentionally optimizes overlay metrics for **on-video alignment** rather than long trailing inertia:

- pace and speed come from synchronized GPX segments, not heavy rolling windows
- isolated GPS spikes are filtered out before rendering
- dense local samples get a light pace smoother to suppress wobble
- sparse GPX gaps keep the last known pace instead of inventing ramps through missing data

When updating telemetry math, validate both preview-time and export-time behavior so the live canvas overlay and processed video stay in sync.

### Auto-sync heuristics

Automatic video/GPX sync combines two signals:

- video creation time / capture time metadata
- video GPS metadata when available

The sync engine now treats GPS as a refinement signal, not unconditional truth:

- GPS can refine time-based sync only when the nearest GPX candidate is temporally plausible **and** spatially close
- weak GPS matches produce warnings and preserve the time-based offset
- GPS-only sync is rejected when no close track match exists

This avoids false auto-sync on looped routes, stale location tags, and mismatched video/GPX pairs.

---

## Environment variables
Create `.env` / `.env.local` in `frontend/` to override defaults if needed.

- `SITE_URL` — public base URL for the site (used in `robots.txt`, `sitemap.xml`, canonical/OG tags and LLM discovery files). Defaults to `https://telemetriq.app`.

- `VITE_WEBMCP`: build-time release flag for browser agent tools. Defaults to off; only the literal value `true` registers tools. Ordinary CI builds keep it off. Set it for GitHub Pages through the repository variable `VITE_WEBMCP`, for Docker through the Compose build argument, or for a local build with `VITE_WEBMCP=true bun run build`. Changing it requires a rebuild; a runtime server environment variable is not enough.

  Only `SITE_URL` needs to be set. The server injects the runtime `SITE_URL` (used for canonical/OG/robots/sitemap) so you can change it without rebuilding the image. The client can also read `SITE_URL` at runtime via `window.__SITE_URL__` (exposed by `/site-config.js`); `VITE_SITE_URL` is no longer required.

Examples:

- Local dev (shell):

```bash
export SITE_URL=http://localhost:5173
bun run dev
```

- Docker Compose (override in `.env` or shell):

```bash
# .env
SITE_URL=https://telemetriq.like-a-freedom.ru

docker compose -f docker-compose.yaml up --build -d
```

robots/sitemap are generated at runtime by the server from `SITE_URL` (Caddy in production; Vite dev middleware locally). The build still emits static copies for convenience, but the server will serve the up‑to‑date files from the single `SITE_URL` value so you can change it without rebuilding.

---

## Contributing 🤝
1. Open an issue describing the bug or feature.
2. Fork the repo and create a branch `feature/your-feature`.
3. Run `bun run lint:fix` and add tests for your changes.
4. Send a PR with a clear description, screenshots/GIFs and tests.

Coding standards: ESLint + Prettier.

## License
This project is licensed under the MIT License.

---

## Support & contact
Open an issue for bugs or feature requests. For quick questions, create a WIP PR.

---
