# Telemetriq Frontend

Vue 3 + TypeScript + Vite frontend for Telemetriq.

## Common commands

- `bun install`
- `bun run dev`
- `bun run build`
- `bun run test`
- `bun run lint`

<a id="browser-agent-tools-webmcp"></a>

## WebMCP

Start with the [example request](../README.md#webmcp-for-browser-agents). The browser exposes the page tools in a secure top-level tab. File selection and download are separate browser actions. A host needs all three capabilities to finish the task on its own.

### Enable WebMCP in a build

- **GitHub Pages** — under **Settings → Secrets and variables → Actions → Variables**, set the repository variable `VITE_WEBMCP` to `true`. Run **Deploy GitHub Pages** again and open a fresh tab.
- **Docker** — from the repository root, run `VITE_WEBMCP=true docker compose -f docker-compose.yaml up --build -d`.
- **Local** — from `frontend/`, run `VITE_WEBMCP=true VITE_BASE_PATH=/ bun run build && bun run preview`.

Vite reads the flag during the build. To disable the tools, unset it or set it to `false`, rebuild, redeploy and reload existing tabs. The manual workflow works with either setting.

### Run an export

1. Call `inspect_project({})`. Use the host’s file action on the returned `inputs.video` and `inputs.gpx` selectors. Wait until both slots are `valid`.
2. Call `open_preview` with the latest `revision`. Poll `inspect_project` until the phase is `preview`. Use `list_overlay_templates` to check supported and required metrics.
3. Call `configure_preview` with that revision and the desired changes. The example below assumes both files start at the same instant.

   ```json
   {"revision":"<current>","overlay":{"templateId":"horizon","metrics":["hr","distance"]},"sync":{"mode":"offset","offsetSeconds":0}}
   ```

4. Pass the returned revision and a fresh `requestId` to `start_export`. Inspect by `jobId` until `ready`, `failed` or `cancelled`. Bring a paused tab to the foreground. Use `cancel_export` with that ID to stop the job.
5. Call `prepare_download` with the ready job ID. Use the host’s download action on the returned selector. Compare the saved byte count with `bytes` and check video duration, dimensions and expected audio before returning the file. Retry an interrupted download with the same job ID.

On `STALE_REVISION`, inspect again before editing. A retry of an accepted export uses the **same request ID and flags**. Replacing inputs, resetting the result or starting another export expires the previous job. Reloading drops ownership even when the browser restores an MP4 for manual download.

Use `allowPartial`, `allowSyncWarning` or `allowMissing` only if the task permits the corresponding gap. A failed sync or zero overlap always blocks export. See the [tool contract and errors](../docs/superpowers/specs/2026-12-26-webmcp-design.md#3-normative-contract).

### Implementation and tests

The adapter in `src/modules/webmcp/` registers the tools, validates calls and returns a limited view of project state. The UI and agent share `useProjectPreview` and `useExportJob`. The latter keeps one current export per tab. The [snapshot and job types](src/modules/exportJob.ts) and [error codes](src/modules/projectErrors.ts) are independent of browser registration. Tool responses omit source filenames, coordinates, absolute times, weight, media bytes, Blob URLs and raw exceptions.

Run the dedicated Chromium tests from `frontend/`. They enable WebMCP in Chromium and exercise real file inputs, encoding, download, comparison with a manual export, reset and cancellation.

```bash
VITE_WEBMCP=true VITE_BASE_PATH=/ bun run build
PAGES_BASE_PATH=/ bun run test:e2e --config=playwright.webmcp.config.ts
```

The [verification record](../docs/superpowers/evidence/2026-12-26-webmcp-release-gates.md) also covers the Pages build and host limitations.

## Templates system

Overlay templates live in `src/modules/templates/`.

- Canonical registration: `src/modules/templates/registry.ts`
- Authoring helper: `src/modules/templates/types.ts` → `defineTemplate(...)`
- Backward-compatible shim: `src/modules/templateConfigs.ts`

When adding a new system template:

1. create the template module
2. export it with `defineTemplate(...)`
3. register it once in `registry.ts`
4. add renderer code only if the template needs a new drawing algorithm

## Telemetry metric pipeline

The overlay pipeline is intentionally split into two stages:

1. `buildTelemetryTimeline(...)` produces responsive per-point telemetry frames from synchronized GPX data.
2. `getTelemetryAtTime(...)` performs preview/export lookups, applies dense-sample pace stabilization, and holds pace across sparse gaps.

Behavioral expectations:

- pace/speed should react quickly to sustained changes visible in video
- isolated GPS spikes should be filtered out
- sparse 3–5 second gaps should not create invented ramps
- preview and export must use the same lookup semantics

When changing telemetry math, prefer behavior-based tests over brittle implementation assertions.

## Auto-sync pipeline

Video/GPX synchronization lives in `src/modules/syncEngine.ts` and is consumed through `src/stores/syncStore.ts`.

Behavioral expectations:

- time metadata is the primary autosync signal when available
- GPS may refine time only when the nearest track point is spatially close and within the expected time window
- GPS-only sync should fail cleanly when no close track match exists
- outside-range time fallbacks should not claim GPS confidence when the GPS evidence is weak

When changing autosync logic, cover both the pure engine (`syncEngine.test.ts`) and store-level propagation (`stores.test.ts`) with real-fixture regressions when possible.

For broader project setup and product-level usage, see the repository root `README.md`.
