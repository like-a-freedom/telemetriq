# WebMCP verification record

26 December 2026 · [Design](../specs/2026-12-26-webmcp-design.md) · [Delivery plan](../plans/2026-12-26-webmcp.md)

## Public GitHub Pages test

[Telemetriq](https://like-a-freedom.github.io/telemetriq/) served the enabled build from [deployment 51953634570](https://github.com/like-a-freedom/telemetriq/actions/runs/51953634570) at `b834b2a`. In one HTTPS session, agent-browser 0.45.1 discovered all seven tools, loaded `sample-3s.mp4` and `test.gpx` through the page inputs, selected Horizon with heart rate and distance, aligned the starts at zero seconds, rendered and saved the MP4.

The saved file matched the receipt at **688,329 bytes**. A separate ffprobe check confirmed H.264 video at 640×360 for 3.000 s and AAC audio for 2.839333 s. This fixture uses an explicit offset. The run did not test automatic alignment, an unattended natural-language client or the later local fixes.

## Local review and regression tests

The checks below cover the review changes through `facac43`. These commits have not been deployed as part of this review.

- `afa80bc` keeps request history separate from media, freezes input samples and dates, and protects startup, cancellation, wake locks and delayed redirects.
- `2bcd983` clears alignment on file replacement, checks navigation and document lifetime, and creates the download link only when requested. A failed navigation leaves the MP4 available for retry.
- `de4148e` orders browser storage operations, ignores outdated restores and reports the same overall progress to the UI and the agent.
- `facac43` keeps the revision stable when automatic sync repeats the same diagnostic. A change to the diagnostic counts as an edit even when the offset stays the same.

| Check | Environment | Result |
|---|---|---|
| Unit suite | Bun, Vitest | 1153 passed, 7 skipped |
| Lint and typecheck/build | Bun, `eslint --max-warnings=0`, `vue-tsc -b`, Vite | Pass |
| Default Playwright suite | 4 projects, dev server, flag off | 254 passed, 8 skipped |
| WebMCP project, root build | Playwright Chromium 161.0.8219.4, `--enable-blink-features=WebMCP` | 2 passed, run repeatedly |
| WebMCP project, `/telemetriq/` hash build | Same browser | 2 passed |
| Pages regression and real export | `playwright.pages.config.ts`, `RUN_REAL_PROCESSING=1` | 4 passed |
| Default build restored | `VITE_WEBMCP=false bun run build` | Passed. No `registerTool` in the generated JavaScript. |

The WebMCP project also verifies that the downloaded bytes equal the page-owned Blob, that a frame at 1 s matches an identical UI-only export in the same browser, and that the overlay region differs from the original fixture. It checks AVC 640x360, 3.000 s within one frame, and AAC via Mediabunny `FilePathSource`.

## Earlier checks on the original implementation

| Check | Environment | Result |
|---|---|---|
| Disabled-build negative control | Playwright Chromium with WebMCP flag | Tests fail on missing page tools as expected |
| Disabled-build negative control | agent-browser 0.45.1 managed Chrome 156.0.8078.47, `webmcp list` | `tools: 0` |
| Enabled-build CLI delivery | agent-browser 0.45.1 managed Chrome 156.0.8078.47, loopback static build | Seven tools; upload through both agent inputs, preview, configuration, start, inspect, `prepare_download`, download; saved 688329 bytes matching the receipt; AVC 640x360, 3.000 s, AAC |
| Build flag forwarding | `docker compose config` with and without `VITE_WEBMCP=true` | Build argument resolves to `"false"` by default and `"true"` when set |

### First review through `2d67851`

A strict review of the implementation against the spec and plan found and fixed six issues, each with a regression test:

- `d811431`: a job cancelled while its result was being persisted could still leave that result in storage for reload; `finalizeResult` now rechecks the publication fence after the write and deletes stale output. Persistence failure now exposes a safe warning while keeping the in-memory result, and the view waits for job ready before auto-redirecting so a slow finalization cannot be cancelled on unmount.
- `bb66382`: the agent download anchor did not react when a mounted result view observed a job becoming ready; the first fix tracked the job phase. The later review moved link creation to explicit preparation.
- `dacbe04`: preview initialization could publish readiness for a replaced input pair; it is fenced by pair identity. Malformed metrics input now returns `INVALID_INPUT` instead of throwing.
- `2d67851`: preview initialization now rotates the project revision as required by R6.

## What remains unverified

- ChatGPT desktop Site tools and Opera Page tools need separate tests of discovery, file grants, download and user prompts in each client.
- The three-run comparison with UI automation is still open. This record makes no performance or unattended consumer-client claim.

## Commands used for local verification

```sh
VITE_WEBMCP=true VITE_BASE_PATH=/ bun run build
PAGES_BASE_PATH=/ bun run test:e2e --config=playwright.webmcp.config.ts

VITE_WEBMCP=true VITE_BASE_PATH=/telemetriq/ VITE_ROUTER_MODE=hash PAGES_BUILD=true bun run build
PAGES_BASE_PATH=/telemetriq/ bun run test:e2e --config=playwright.webmcp.config.ts

VITE_SITE_URL=https://like-a-freedom.github.io VITE_WEBMCP=true VITE_BASE_PATH=/telemetriq/ VITE_ROUTER_MODE=hash PAGES_BUILD=true bun run build
PAGES_BASE_PATH=/telemetriq/ VITE_SITE_URL=https://like-a-freedom.github.io RUN_REAL_PROCESSING=1 bun run test:e2e:pages

bun run test
bun run lint
VITE_WEBMCP=false bun run build
bun run test:e2e --reporter=list
```

## After the next deployment

1. Repeat the [T8 HTTPS run](../plans/2026-12-26-webmcp.md#t8--production-compatibility-and-rollout--r10) against the deployed commit in a fresh tab. Confirm the saved bytes, duration, dimensions and audio. Retry delivery without re-encoding.
2. Run the same task in each available consumer client with authorized fixtures. Record the version, discovery, calls, saved file, verification and every manual step.
3. Require three consecutive unattended deliveries before describing a specific client as autonomous. If a regression exposes private data or delivers a stale result, disable the build flag, redeploy and verify the manual workflow.
