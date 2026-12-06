# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[1.4.0]: https://github.com/like-a-freedom/telemetriq/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/like-a-freedom/telemetriq/compare/v1.2.0...v1.3.0
