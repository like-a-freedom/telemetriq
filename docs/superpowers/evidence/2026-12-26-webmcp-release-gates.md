# WebMCP release gates and local evidence

Date: 26 December 2026. Branch `master`, implementation commits `03670bd` through `2d67851`. Ordinary builds keep `VITE_WEBMCP` off; no production deployment was performed. This record contains no personal media.

## Decision status

The implementation is complete and the release flag stays off in ordinary builds until the production HTTPS candidate and at least one real consumer host pass the gates in [the plan](../plans/2026-12-26-webmcp.md). The remaining gates are blocked by deployment and host access, not by code.

## Verified locally

| Check | Environment | Result |
|---|---|---|
| Unit suite | Bun, Vitest | 1129 passed, 7 skipped |
| Lint and typecheck/build | Bun, `eslint --max-warnings=0`, `vue-tsc -b`, Vite | Pass |
| Default Playwright suite | 4 projects, dev server, flag off | 254 passed, 8 skipped |
| WebMCP project, root build | Playwright Chromium 161.0.8219.4, `--enable-blink-features=WebMCP` | 2 passed, run repeatedly |
| WebMCP project, `/telemetriq/` hash build | Same browser | 2 passed |
| Pages regression and real export | `playwright.pages.config.ts`, `RUN_REAL_PROCESSING=1` | 4 passed |
| Disabled-build negative control | Playwright Chromium with WebMCP flag | Tests fail on missing page tools as expected |
| Disabled-build negative control | agent-browser 0.45.1 managed Chrome 156.0.8078.47, `webmcp list` | `tools: 0` |
| Enabled-build CLI delivery | agent-browser 0.45.1 managed Chrome 156.0.8078.47, loopback static build | Seven tools; upload through both agent inputs, preview, configuration, start, inspect, `prepare_download`, download; saved 688329 bytes matching the receipt; AVC 640x360, 3.000 s, AAC |
| Build flag forwarding | `docker compose config` with and without `VITE_WEBMCP=true` | Build argument resolves to `"false"` by default and `"true"` when set |
| Normal build restored | `bun run build` with flag unset | Pass; no `registerTool` module in `dist` |

The WebMCP project also verifies that the downloaded bytes equal the page-owned Blob, that a frame at 1 s matches an identical UI-only export in the same browser, and that the overlay region differs from the original fixture. It checks AVC 640x360, 3.000 s within one frame, and AAC via Mediabunny `FilePathSource`.

## Post-review fixes

A strict review of the implementation against the spec and plan found and fixed six issues, each with a regression test:

- `d811431`: a job cancelled while its result was being persisted could still leave that result in storage for reload; `finalizeResult` now rechecks the publication fence after the write and deletes stale output. Persistence failure now exposes a safe warning while keeping the in-memory result, and the view waits for job ready before auto-redirecting so a slow finalization cannot be cancelled on unmount.
- `bb66382`: the agent download anchor did not react when a mounted result view observed a job becoming ready; the computed anchor now tracks the reactive job phase.
- `dacbe04`: preview initialization could publish readiness for a replaced input pair; it is fenced by pair identity. Malformed metrics input now returns `INVALID_INPUT` instead of throwing.
- `2d67851`: preview initialization now rotates the project revision as required by R6.

After these fixes the full unit suite, lint, build, default Playwright suite, both WebMCP deployment shapes and the Pages real-processing regression were rerun with the results above.

## Not verified yet

| Host or gate | State | Reason |
|---|---|---|
| Production HTTPS candidate via agent-browser | Pending | Requires pushing the local commits and setting repository variable `VITE_WEBMCP=true` (or a deployed candidate URL). Not performed without approval. |
| ChatGPT desktop Site tools | Pending | ChatGPT.app 26.1218.51550 is installed, but macOS Accessibility permission for automation is not granted and no deployed HTTPS candidate exists. Account policy and file permission behavior are unknown. |
| Opera AI / Neon Chat | Pending | Opera is not installed on this machine. |
| Three-run comparative study against UI automation | Pending | Needs the deployed HTTPS candidate and a capable consumer host. |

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

## Next gate procedure

1. Approve pushing `master`; set repository variable `VITE_WEBMCP=true` on the candidate only; deploy the Pages build.
2. Run the T8 agent-browser CLI sequence from the plan against the exact HTTPS origin and save the artifact to a fresh directory. Verify bytes, codec, dimensions, duration and audio, then disable the flag if any gate fails.
3. With Accessibility permission granted, try a clean natural-language task in ChatGPT desktop Site tools without naming tools or using extensions. Mark Opera untested unless it is installed.
4. Record host, version, build, discovery, invocation, saved bytes, verification, human actions and outcome per host. Label autonomy only after three complete unattended deliveries on that host.
