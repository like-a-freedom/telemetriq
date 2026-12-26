# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.6.2] - 2026-12-26

### Fixed

- Export job ownership is now isolated per request: a stale start cannot launch a render after inputs were replaced, cancelled or saved jobs are fenced from late writes, and finished media expires from tab memory instead of being retained for the whole session.
- Recovery of a restored tab no longer resurrects cancelled work or lets a late checkpoint read reset a newer export.
- Unchanged sync diagnostics no longer rotate the project revision, so an agent holding the current revision is not rejected after re-inspecting the same state.

### Changed

- Agent setup instructions moved to the top of the README, ahead of screenshots, with requirements for the agent host stated up front.
- Shared export logic no longer depends on the WebMCP adapter, and a delayed wake-lock request no longer stalls export launch.

## [1.6.1] - 2026-12-26

### Fixed

- `start_export` idempotent replay now returns the acceptance phase (`starting`) like the initial receipt, while `inspect_project` continues to report the live job phase.
- Raised the coverage-instrumented NV12 blend performance budget so shared CI runners no longer fail the release pipeline on instrumentation noise.

## [1.6.0] - 2026-12-26

### Added

- Direct WebMCP page tools behind the build-time `VITE_WEBMCP=true` release flag (off in ordinary builds): seven closed-schema tools for project inspection, template listing, preview editing, export start/cancel and job-bound download delivery. Compatible user agents can import files through the standard inputs, configure overlay and sync, render the MP4 in the browser and return a verified artifact.
- Shared preview operations and validated overlay/sync rules used by both the preview UI and agent tools, with atomic edits, revision tracking and bounded state projections.
- One cancellable export job owner per tab for UI and agent starts, with replay-safe request IDs, job-identity fencing, wake-lock handling and delivery receipts.
- Job-bound browser download anchor on the result page, reusing the inline result URL or creating a managed URL on demand.
- Race-safe video and GPX upload slots with per-slot status/error state, generation guards, agent input selectors and accessible names.
- Dedicated WebMCP Playwright project with a real render and verified MP4 delivery test, plus a dedicated CI job, build-flag wiring for Docker, Compose and GitHub Pages, and local release-gate evidence.
- Horizon backdrop and smooth gradient overlay refinements, including smootherstep easing and anchored backdrop bounds.

### Changed

- Preview Continue, preview edits and export starts now share the project preview lifecycle and single export coordinator; cancellation restores the preview with existing edits, and auto-redirect waits for the owned job to be ready.
- Telemetry pace and speed report stopped pace accurately and react faster to sustained changes.
- Upload privacy copy now explains local processing and the provider-dependent access of a connected AI agent.
- CI workflows and Docker base images updated to current Bun, Node and Playwright runtimes.

### Fixed

- Upload races no longer resurrect stale media after an invalid replacement, removal or slow earlier parse.
- Cancellation during finalization cannot leave a persisted result for reload, and persistence failure warns while keeping the in-memory result.
- Preview initialization is fenced by input-pair identity, malformed metric payloads return `INVALID_INPUT`, and the project revision rotates when preview initialization settles.
- Result page reveals the agent download anchor when a mounted view observes the job becoming ready.
- WebMCP partial registration aborts the whole tool group, BFCache restoration rebinds once, and simulated dev mode never exposes tools.

## [1.5.0] - 2026-12-19

### Added

- Threaded `@ffmpeg/core-mt` fallback transcoding when cross-origin isolated, with automatic fallback to single-threaded FFmpeg.
- Presentation-order B-frame reordering (`createFrameOrder`) before overlay compositing with bounded GPU frame buffering and 1 us round-down drift handling.
- Safari 27.2+ hardware AVC encoding preference for HEVC sources with SPS implicit range detection (`hasImplicitAvcRange`) to preserve limited/full range contrast.
- Performance tests covering 10k B-frame reordering, 10k Safari AVC SPS descriptor parses, 300 LFrame overlay renders, and 4K single-entry overlay cache reuse.

### Changed

- Removed redundant FFmpeg remux after MP4 export in `ProcessingView`.
- Updated frontend dependencies to latest versions, pairing TypeScript 7 (`@typescript/native`) with the TypeScript 6 compatibility API for `vue-tsc` and ESLint, and typechecking Playwright E2E fixtures in `test:e2e`.
- Decoder setup now falls back to the browser default decoder when explicit hardware acceleration is unsupported, and unsupported source dimensions fail instead of silently downscaling.

### Fixed

- Preserved variable frame rate presentation timestamps in both buffered and streaming MP4 muxers (omitting fixed track `frameRate` and using the encoded output codec).
- Fixed LFrame label glyph overhang overlap and column overflow in Firefox by sharing `layoutTrackedLabel` between fitting and drawing, centering on actual ink bounds, and drawing label strokes before fills.
- Hardened `avcRange` SPS bounds/emulation-prevention/trailing-bit parsing, `codecManager` `isConfigSupported` error handling and codec cleanup, `videoProcessor` encoder cleanup and audio `decoderConfig` handling, and `ffmpegUtils` termination and non-zero exit status checks.

## [1.4.0] - 2026-12-06

### Added

- Dedicated Web Worker video processing (`WorkerVideoProcessor` + `videoProcessorWorker`) with automatic main-thread fallback and structured-clone safe payload unwrapping for reactive Vue state.
- OPFS `createSyncAccessHandle()` streaming mux support for Dedicated Web Workers (enabling streaming disk writes on iOS Safari where `createWritable()` is unavailable) with chunked writes and stale temporary file cleanup.
- Web Worker font loading via `globalThis.fonts` in `ensureTrailRunFonts` so exported overlays match preview typography.

### Changed

- Codec selection in `codecManager` now prefers hardware acceleration across all codec candidates (e.g. hardware AVC over software HEVC on iOS VideoToolbox) before falling back to `no-preference` or `prefer-software`, and requests `prefer-hardware` on `VideoDecoder`.
- Overlay renderer now caches single-entry reusable canvases up to 4K (`3840x2160`) without reallocating on cache miss, and composites directly onto 2D export canvases instead of doing a synchronous WebGPU `onSubmittedWorkDone()` round-trip per frame.
- Telemetry pace lookup (`_interpolatePace`) now uses an `O(log N + K)` backward window scan instead of `O(N)` full-timeline filtering per frame, and trail-run HR/elevation history is computed only for the `trail-run` layout.
- Codec queue backpressure now uses event-driven `dequeue` listeners and a slot-based in-flight frame gate instead of `setTimeout(0)` polling and full-queue drains.
- Large result blobs (> 64 MB) on Apple mobile WebKit skip redundant main-thread persistence to reduce memory pressure and finalization stalls.
- Frontend dependencies updated to latest compatible versions (`vite`, `vite-ssg`, `vitest`, `vue`, `vue-router`, `mediabunny`, `eslint`, `@typescript-eslint/*`, `vue-tsc`, and others; TypeScript kept on `6.0.3` for `typescript-eslint` compatibility).

## [1.3.0] - 2026-11-08

### Added

- Ghost Run HUD overlay template: translucent metric panels, a live route line
  with a heart-rate badge, and track time shown as a 24-hour wall clock.
- GPS coordinates and recording timestamps (`latitude`, `longitude`, `timestampMs`)
  on telemetry frames, powering route-based overlays.
- GitHub Pages deployment with a verified static build, plus an optional
  hash-based router mode (`VITE_ROUTER_MODE=hash`) for hosting from a subpath.
- `medium` and `semibold` font weights in typography presets across all templates.
- Bundled Barlow Semi Condensed fonts for the trail-run overlay.

### Changed

- Overlay typography aligned across templates to prevent overflow; classic layout
  rows now fit the canvas width; arc gauge and hero number polished.
- All dependencies updated to their latest versions (vue, vite, pinia, vue-router,
  mediabunny, eslint, playwright, vitest and others).

### Fixed

- Overlays no longer paint invalid telemetry values (NaN or empty) in any template.
- Ghost Run heart badge aligns with the pulse value.
- The production build includes all required site assets and resolves the web
  manifest from the configured base path.

[1.6.2]: https://github.com/like-a-freedom/telemetriq/compare/v1.6.1...v1.6.2
[1.6.1]: https://github.com/like-a-freedom/telemetriq/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/like-a-freedom/telemetriq/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/like-a-freedom/telemetriq/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/like-a-freedom/telemetriq/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/like-a-freedom/telemetriq/compare/v1.2.0...v1.3.0
