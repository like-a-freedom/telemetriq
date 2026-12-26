# Direct WebMCP for Telemetriq · end-to-end video export

**Status on 26 December 2026** — WebMCP is enabled on [GitHub Pages](https://like-a-freedom.github.io/telemetriq/). The [verification record](../evidence/2026-12-26-webmcp-release-gates.md) distinguishes the deployed build from local fixes and lists untested clients. [Delivery plan](../plans/2026-12-26-webmcp.md) · [Product constraints](../../../PRODUCT.md) · original baseline `b247967`.

**Decision.** Ship page tools on the existing HTTPS site. A compatible user agent opens Telemetriq, supplies authorized video and GPX files, configures sync and overlay, starts real processing, monitors it, saves the MP4 and returns the verified artifact. The user can authorize the task once when their host allows it. Telemetriq adds no installation, second confirmation dialog, API key, browser extension, local MCP server or cloud service. The browser remains the only media processor. Full delivery is a v1 requirement. Preview alone does not qualify.

## 1. What “direct” means in production

The browser mediates discovery and execution on a live document. An agent visiting the site can discover its tools without prior server configuration. There is no MCP endpoint at the website URL. A generic MCP client with only HTTP or stdio support needs its own browser integration. That integration belongs to the client.

| User environment | What is established | What Telemetriq must verify |
|---|---|---|
| ChatGPT desktop built-in browser, including Codex tasks there | [OpenAI Site tools](https://learn.chatgpt.com/docs/webmcp) describes automatic discovery and document registration. [Help Center](https://help.openai.com/en/articles/20001423) describes account, model, site and confirmation policies. | Test the actual account and app version. No inference about ChatGPT web, Codex CLI, arbitrary extensions or silent file access. |
| Opera AI and Neon Chat | [Opera announcement](https://press.opera.com/2026/12/10/opera-webmcp-browser-ai/) and [implementation tracker](https://github.com/webmachinelearning/webmcp/blob/main/implementation-status.md) describe built-in use. | Check API generation, page tools setting, file selection, download and prompts independently. |
| Personal agent with [agent-browser](https://agent-browser.dev/webmcp) | Managed Chrome provides separate file, WebMCP and download capabilities. Reference automation client already in frontend dependencies. | Prove complete real calls on the deployed build, without page injection. This CLI is test equipment, never a site prerequisite. |
| Ordinary browser or unsupported host | Browser API availability alone supplies no agent. In a clean local Chrome 159 session registration was absent by default. | Preserve the full manual workflow with no broken controls, warnings or forced setup. |

**File boundary.** WebMCP takes structured parameters. It does not grant filesystem access. [Imperative attachments](https://github.com/webmachinelearning/webmcp/issues/81) are a proposal. A host needs independent authority to populate two standard file inputs and receive downloads. End-to-end autonomy requires all three capabilities: page tools, input files and output delivery. A user attaching the files manually is assisted operation. Report this honestly. Host prompts and policy denials always win. Never ask a user to disable safeguards.

**Compatibility.** Bind the tested `document.modelContext.registerTool` shape documented by OpenAI and [Chrome](https://developer.chrome.com/docs/ai/webmcp/updates). The [draft explainer](https://github.com/webmachinelearning/webmcp) describes a different `window.toolManager` API. [Chromium intent](https://groups.google.com/a/chromium.org/g/blink-dev/c/2EcldxQtHjE/m/6usSpTVQAQAJ) targets M162 and discusses older API removal in M166. Verify [actual availability](https://chromestatus.com/feature/5117755740913664) at release. Add another binding only against a working target, behind the same contract tests. Never register both. An origin trial can enable a particular origin during testing. It cannot grant an agent access to files.

### Early feasibility test on loopback

On 26 December, a temporary production build, loopback origin, agent-browser 0.45.1 and explicitly selected headless Chrome 159.0.8154.113 completed upload of the [checked-in fixtures](../../../frontend/e2e/fixtures/README.md), Horizon selection, actual rendering, invocation of a test readiness tool and download in one session. The probe tool and an anchor targeting the existing result Blob were inserted temporarily in memory. Rendering used UI controls. In a separate Playwright Chromium 161 run the existing picker button produced no download event within 3.5 s, and a direct Blob anchor worked. Saved output had H.264 640×360 for 3.000 s and AAC for 2.839333 s, matching source track durations. This proves the parts can coexist. It proves neither production discovery of Telemetriq tools nor sync accuracy, visual quality or consumer-client delivery. The fixture lacks reliable automatic sync. Use explicit offset 0 in acceptance tests.

### Options considered

- **Selected:** WebMCP commands plus standard browser file controls. One deployment and shared business rules. Host capabilities determine the last mile.
- **UI automation alone:** already viable for many actions. Keep as control and fallback. It must reconstruct warnings, constraints and job identity from the screen.
- **Dedicated local MCP + browser driver:** can serve stdio-only clients and enforce output directories. Requires installation, updates and local authority. Reconsider only for an explicit no-browser-client requirement.
- **Remote MCP, upload storage or cloud transcoding:** introduces media transfer, infrastructure and a different privacy promise. Excluded. A polyfill cannot manufacture a consenting agent or file grants.

## 2. User journey and ownership

Example task: “Use these two files, align their starts, show heart rate and distance on Horizon, and give me the finished video.” In an authorized session the agent completes the following without human UI actions.

1. Open a fresh top-level Telemetriq page. Discover tools. Inspect before replacing anything. A nonempty user project requires a fresh tab or explicit authority to replace it. A restored previous result must never be treated as this run.
2. Use the host's file action on each labeled input indicated by `inspect_project`. Wait for both files to parse. Call `open_preview` with the current revision. Inspect the prepared timeline and sync outcome. Call `list_overlay_templates` if needed.
3. Call `configure_preview` with the desired settings. Read back the effective values, warnings and revision. If the task accepts the current defaults, this step may be skipped. Never infer a zero offset just to force completion.
4. Call `start_export` once with a client request ID. Poll `inspect_project` with the returned job ID. The agent can handle another task while its browser keeps this tab alive. It can cancel the job.
5. On `ready`, call `prepare_download`. Use the host download action on the returned link. Verify the saved file, then return a local path, attachment or host artifact reference. If only the link is available, report “ready to save”. Do not claim delivery.

**Boundaries.** A project is one loaded input pair and current settings. A revision identifies its editable state in one document. An export job owns a frozen snapshot and one processor. A result belongs to exactly one successful job. Delivery is the host's possession of the file. The page cannot attest to that event.

[Files](../../../frontend/src/stores/filesStore.ts), [sync](../../../frontend/src/stores/syncStore.ts), [settings](../../../frontend/src/stores/settingsStore.ts) and [processing](../../../frontend/src/stores/processingStore.ts) retain their existing responsibilities. Share application operations between UI and tools. Keep domain code independent of browser registration. No second telemetry model, duplicate parser, event bus, generalized store access or copied template list. Extract only operations with real callers. A thin browser adapter translates inputs and projects bounded outputs. No worker or codec change is required by the interface.

## 3. Normative contract

**R1 · Discovery.** Register once per top-level secure document after router readiness and result restoration. Keep all seven tool names stable across SPA routes. No URL parameter, extra app switch or preview-only registration. Support history and hash routing. The Pages deployment sets `VITE_WEBMCP=true` at build time. Other builds default to off. Missing, disabled or incompatible API means no registration. Use a single abort signal per group. Await registration, reject calls until complete and abort the whole group on partial failure. Dispose on pagehide and HMR, rebind once on persisted pageshow. Invalidate old callbacks before abort. A failed binding must never block normal app startup. Never advertise cross-origin access.

**R2 · Wire rules.** Closed JSON objects throughout. Required fields unless marked `?`. Strict types, finite numbers, no coercion or ignored keys. Use runtime validation in addition to schemas. English tool descriptions explain intent and effects. Mark only the two reads with `readOnlyHint:true`. UUIDs are opaque strings generated per document, revision or job. Use exact registry membership, not lookup fallbacks. Return plain JSON objects with `ok`. No raw Pinia, executable strings, MCP-server envelope or binary payload. Hosts can wrap results. Check both transport and inner success.

| Tool | Input | Success and effect |
|---|---|---|
| `inspect_project` | `{jobId?}` | Read phase, revision and phase-specific safe fields below. A supplied job ID must match. |
| `list_overlay_templates` | `{}` | Return `templates:[{id,name,description,supported,required,supportsPosition}]` in selector order. Only bundled metadata. |
| `open_preview` | `{revision}` | On ready upload, run existing Continue action once. Return `{ok:true,phase:"opening"}`. Inspect until preview. |
| `configure_preview` | `{revision,overlay?,sync?}` | At least one change group. Return `{ok:true,changed}` plus updated preview inspection fields. Both groups succeed together. |
| `start_export` | `{revision,requestId,allowPartial?,allowSyncWarning?,allowMissing?}` | Starts real processing. Return `{ok:true,jobId,phase}` immediately after acceptance. Three booleans default false. |
| `cancel_export` | `{jobId}` | Stop the active processor and pending start. Return `{ok:true,jobId,phase:"cancelling"}` or the already terminal phase. |
| `prepare_download` | `{jobId}` | Only for a ready job. Open Result if necessary, await its mounted anchor and return `{ok:true,jobId,selector,bytes,mime:"video/mp4"}`. Repeat returns the same link. No native picker or irreversible action. |

**R3 · Inputs and state.** Derive phase from actual route, readiness, loads and owned job. During navigation report `opening` until mount, timeline and auto-sync settle. Disable competing writes. Read fields are allowlisted:

- Upload: `phase:"upload", revision, video, gpx, inputs:{video,gpx}`. Each file status is empty, loading, valid or invalid. Return fixed selectors `[data-agent-input="video"]` and `[data-agent-input="gpx"]` on actual file inputs, with accessible names “Video file” and “GPX track”. Supply an input-specific safe error code on rejection. Prevent racing replacements from publishing old parses. Invalid replacement invalidates the slot even when the previous pair was ready.
- Preserve [video validation](../../../frontend/src/modules/validation/videoValidator.ts) and [GPX parsing](../../../frontend/src/modules/gpxParser.ts). MP4/MOV/M4V ≤4 GiB, ≤3600 s and decodable, GPX ≤50 MiB, nonempty. Large videos may have reduced metadata. Agent export requires at least two valid time-ordered points spanning positive time. Never promise that all codecs within these containers will work.
- Preview: `phase:"preview",revision,video:{durationSeconds,width,height},trackSeconds,overlay:{templateId,metrics,position?},present,powerSource,missing,sync:{mode,offsetSeconds,autoSynced,hasWarning,hasError,coverageSeconds}`. Unknown or custom current template returns null overlay. Agent must explicitly select a named one. No arbitrary style patches.
- Job: `phase,jobId,requestId,percent,processingPhase,warningCodes`. Add `bytes,mime` only for ready, `code,next` on failure. No raw error messages. Return `phase:"restored"` for an unowned restored result with no active input pair. Do not expose it through agent result tools. On the upload route with a restored result, include the R3 upload fields and selectors alongside phase restored so the host can supply a new pair. New input invalidates prior ownership. After failure or cancellation, retain last job inspection by ID until the next accepted job or new input. Unqualified inspection returns the editable preview once remounted.

**R4 · Edit semantics.** `overlay={templateId,metrics,position?}` replaces the exact enabled set of toggleable metrics. Nonempty unique MetricType array bounded by the shared metric map. Exclude custom via [selector metadata](../../../frontend/src/modules/templates/registry.ts). Validate unsupported and required flags before changing anything. Same template keeps unrelated settings. Switching reuses UI defaults and constraints, including existing custom-to-named behavior, then applies explicit flags. Position only for supporting templates, one of top-left, top-right, bottom-left, bottom-right. Fixed template elements can remain visible. Show the resulting configuration in the normal preview.

“Supported” comes from the template, “enabled” from effective flags, “present” from at least one finite sample in the prepared track. Do not equate any of these with continuous coverage. Summarize [frames](../../../frontend/src/modules/telemetry/timeline.ts) once per timeline. Map hr, pace, distance, time, speed, grade, elevation, cadence, power respectively to hr, paceSecondsPerKm, distanceKm, movingTimeSeconds, speedKmh, gradePercent, elevationM, cadenceRpm, powerWatts. Zero counts. Use [existing provenance](../../../frontend/src/modules/telemetry/powerEstimator.ts) to report recorded, estimated or absent power. Never infer weight. Preserve any user-provided weight and existing renderer semantics. `missing = enabled − present` in shared map order.

**R5 · Synchronization.** Omitted sync preserves the current choice for the same pair. Replacing either file clears manual alignment. Changing runner weight alone preserves it. Accept exactly `{mode:"auto"}` or `{mode:"offset",offsetSeconds:number}`. Explicit auto reruns the existing [time-first engine](../../../frontend/src/modules/syncEngine.ts) with current metadata, intentionally replacing manual selection. An auto failure remains visible and blocks export. Explicit offset follows [lookup math](../../../frontend/src/modules/telemetry/lookups.ts): GPX seconds = video seconds + offset. For video duration V and track span T, coverage is `max(0,min(V,T-offset)-max(0,-offset))`. Reject nonfinite or zero-overlap manual values. Do not clamp large valid offsets. Partial coverage is allowed only with explicit policy. Coverage measures time intersection, not signal continuity. Use the actual manual override flag, since applying a manual wall clock can yield automatic status. Preserve historical warnings separately from blocking current automatic warnings. Never expose raw GPS or warning text.

**R6 · Atomicity and concurrency.** Change revision on input replacement, successful parsing, preview initialization, effective config, weight or sync change from any caller. A no-op keeps its revision. Validate both proposed groups and compute the next values before committing synchronously. Check revision again after any await. No intermediate template switch. Invalid combined edits leave both groups untouched. Return stale revision on conflict and require inspection. A valid auto run that finds no match is a completed diagnostic with `hasError:true`. Do not replace manual alignment implicitly.

**R7 · Real export.** Preflight requires current named config, usable track, resolved sync, positive overlap and no active job. Require allowSyncWarning for current auto warnings, allowPartial for coverage shortfall exceeding one frame (1/fps, or zero tolerance if unavailable), and allowMissing for absent enabled metrics. None bypasses a failed sync or zero coverage. Only set flags when consistent with the task. Absent evidence for alignment, report the blocker. Never silently force zero. An authorized offset of zero means “align starts”.

Reserve one job before routing or awaiting. `requestId` is a client-chosen ASCII token matching `^[A-Za-z0-9_-]{1,64}$`. Retain accepted request keys, normalized flags and job IDs for the document. Only the current job retains media. Release previous snapshots and output references on replacement or reset. Replay the same ID and flags before checking revision. Changed flags return `REQUEST_CONFLICT`. A superseded or reset job returns `JOB_EXPIRED`. No duplicate processor, persisted request ledger or implicit restart. Reject competing starts including UI double clicks. A new job requires a fresh request ID. UI starts use the same coordinator with internal IDs and existing human validation rules.

Capture immutable config, file references, prepared telemetry inputs, weight and offset at acceptance. Reuse the [processing path](../../../frontend/src/views/ProcessingView.vue) and its worker selection. Remove competing unconditional mount/watch starts. Existing manual entry, restore and interrupted handling must keep working. No new output presets or arbitrary transcoding API. Export the existing overlay MP4 with existing audio behavior.

```text
upload -> opening -> preview -> starting -> processing <-> paused
                                           processing -> finalizing -> ready
starting / processing / paused / finalizing -> cancelling -> cancelled
starting / processing / paused / finalizing -> failed
```

A job is ready only after successful processing and a nonempty matching Blob. 100% progress, persisted metadata or a previous result cannot establish readiness. Keep the active tab alive. Preserve pause/resume on visibility changes, surface paused state, release wake lock on all exits. Cancellation marks the run invalid before stopping the processor. Fence all late progress, resolution, rejection and persistence by job identity. Serialize storage cleanup before a subsequent job. On cancellation or agent export failure restore the preview with the same edits and sync. Manual export failures keep the existing UI error controls. On an unexpected route exit while busy, cancel and stay on the chosen route. Never leave a running processor behind an unmounted view. Closing/reloading loses live ownership. No promise of resume. Aborting a WebMCP call after job acceptance does not cancel the job. Inspect by request ID via the current job fields before retrying.

**R8 · Delivery.** Render a real anchor with `data-agent-download="<jobId>"`, `download="telemetriq-<jobId>.mp4"` and a managed object URL for the active Blob. Reuse the existing URL when available. Create a temporary one only on demand if inline playback is disabled. Revoke owned URLs on replacement, reset or exit, never before download can start. Keep the [existing picker](../../../frontend/src/views/ResultView.vue) for manual use and expose the direct link as an accessible alternative only after preparation. Never send a Blob URL to the model. Recheck job identity after navigation and verify the rendered anchor’s URL and filename before returning its selector. Leaving Result releases a temporary URL. A ready job can prepare another link without re-encoding.

The host downloads to a fresh authorized target without overwriting existing files. Verify a completed download, byte count equal to the ready result, readable MP4 video track and positive duration. Compare duration and orientation-aware display dimensions with input, allow one frame of video-time rounding. Check expected audio when supported. Return the actual artifact reference and warnings. A host without media inspection must distinguish saved but unverified from verified. An interrupted or denied download leaves the result retryable without encoding again. No output paths, file bytes, base64, remote URLs or arbitrary selectors accepted as page arguments.

**R9 · Failures and privacy.** Failure is `{ok:false,code,next}`, optionally `metrics` from known IDs only. Use these stable pairs. Schema and host denials can occur before invocation.

| Codes | next |
|---|---|
| INVALID_INPUT, UNKNOWN_TEMPLATE, UNSUPPORTED_METRICS, REQUIRED_METRICS, UNSUPPORTED_POSITION | CHECK_SCHEMA |
| FILE_INVALID, TRACK_INVALID | REPLACE_INPUT |
| NOT_READY, STALE_REVISION, BUSY, WRONG_PHASE, REQUEST_CONFLICT | INSPECT_PROJECT |
| SYNC_REQUIRED, NO_OVERLAP | SET_SYNC |
| SYNC_WARNING, PARTIAL_COVERAGE, MISSING_METRICS | REVIEW_POLICY |
| JOB_EXPIRED, JOB_NOT_FOUND | OPEN_PROJECT |
| PROCESSING_FAILED, RESULT_UNAVAILABLE, INTERNAL | USE_UI |

Validate lifecycle, shape, replay, ownership, revision and domain rules in that order where applicable. No source path, filename, absolute activity time, coordinates, weight, individual sensor values, raw media, arbitrary metadata, exception detail or debug stores in tool results. Treat imported strings as untrusted. No new network requests, telemetry service or model calls. Allow only top-level same-site use. Never interpolate title, GPX text or filenames into tool instructions. Browser permission checks govern use. Agent actions are visible in the same project and can consume CPU and battery. Keep the existing Cancel control usable. Agent hosts may see the UI, names and results separately. Document this limit in user-facing privacy copy. Keep `__e2eStores` confined to its current dev gate.

### Example exchange after opening preview

```json
{"revision":"9db916e1-51f7-4486-8343-7d93ee84d690","overlay":{"templateId":"horizon","metrics":["hr","distance"]},"sync":{"mode":"offset","offsetSeconds":0}}
```

Use the **returned** revision for the next command. Example request and acceptance:

```json
{"revision":"524b629a-b83a-48ef-a883-b32c992a3121","requestId":"run-01"}
```
```json
{"ok":true,"jobId":"4d0bfa10-8134-45f0-a98d-1a81f6289605","phase":"starting"}
```

Example rejection for Horizon with speed:

```json
{"ok":false,"code":"UNSUPPORTED_METRICS","metrics":["speed"],"next":"CHECK_SCHEMA"}
```

## 4. Release decision

The repository owner enabled the Pages build for direct use. The CLI completed a public HTTPS export at `b834b2a`. Consumer-client certification remains open.

**R10 · Acceptance.** Require the [plan's](../plans/2026-12-26-webmcp.md) full-path tests and fallback suite. Certify per host and version: discovery, invocation, file import, actual render, saved artifact, verification, approvals. Announce direct user-agent support only after a normal consumer browser discovers and executes tools on the HTTPS release candidate. Claim autonomous completion only for combinations that return verified media without manual steps after initial authorization. If no consumer passes delivery, label that client assisted or unsupported. Do not introduce a mandatory local server to improve a compatibility claim. Disable the release flag and redeploy to roll back. Existing tabs need reload. No data migration.
