import { describe, it, expect, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { createRouter, createMemoryHistory, type Router } from 'vue-router';
import type { TrackPoint } from '../core/types';
import { getAllTemplateMetadata } from '../modules/templates';
import {
    TOOL_NAMES,
    makeDescriptors,
    parseCall,
    makeFailure,
} from '../modules/webmcp/contract';
import { createProjectSession } from '../modules/webmcp/project';
import type { ExportSnapshot } from '../modules/exportJob';
import type { JobPort } from '../modules/webmcp/project';
import { useFilesStore } from '../stores/filesStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useSyncStore } from '../stores/syncStore';
import { useProcessingStore } from '../stores/processingStore';
import { useProjectPreview } from '../composables/useProjectPreview';

const CANARY = 'CANARY-SECRET-12345';

function makePoints(
    count: number,
    { intervalMs = 5_000, hr = true }: { intervalMs?: number; hr?: boolean } = {},
): TrackPoint[] {
    return Array.from({ length: count }, (_, i) => ({
        lat: i * (15 / 111_320),
        lon: 0,
        ele: 100 + i,
        time: new Date(i * intervalMs),
        hr: hr ? 140 + i : undefined,
    }));
}

function makeTestRouter(): Router {
    const stub = { render: () => null };
    return createRouter({
        history: createMemoryHistory(),
        routes: [
            { path: '/', name: 'upload', component: stub },
            { path: '/preview', name: 'preview', component: stub },
            { path: '/processing', name: 'processing', component: stub },
            { path: '/result', name: 'result', component: stub },
        ],
    });
}

interface FakeJobRecord {
    jobId: string;
    requestId: string;
    flagsKey: string;
    phase: string;
}

function makeFakeJobPort(): JobPort & { startCalls: number; throwOnInspect: boolean } {
    const ledger = new Map<string, FakeJobRecord>();
    let active: FakeJobRecord | null = null;
    let counter = 0;
    const port = {
        startCalls: 0,
        throwOnInspect: false,
        currentJobId: () => active?.jobId ?? null,
        hasActiveJob: () => active !== null && active.phase === 'processing',
        lookupReplay(requestId: string, flagsKey: string) {
            const existing = ledger.get(requestId);
            if (!existing) return null;
            if (existing.flagsKey !== flagsKey) {
                return makeFailure('REQUEST_CONFLICT');
            }
            return { jobId: existing.jobId };
        },
        start(_snapshot: ExportSnapshot, input: { requestId: string; allowPartial: boolean; allowSyncWarning: boolean; allowMissing: boolean }) {
            port.startCalls += 1;
            counter += 1;
            const flagsKey = JSON.stringify([input.allowPartial, input.allowSyncWarning, input.allowMissing]);
            active = { jobId: `job-${counter}`, requestId: input.requestId, flagsKey, phase: 'processing' };
            ledger.set(input.requestId, active);
            return { ok: true as const, jobId: active.jobId, phase: 'starting' as const };
        },
        inspect(jobId?: string) {
            if (port.throwOnInspect) throw new Error(CANARY);
            const record = jobId ? [...ledger.values()].find((r) => r.jobId === jobId) : active;
            if (!record) return makeFailure('JOB_NOT_FOUND');
            return {
                ok: true as const,
                phase: record.phase,
                jobId: record.jobId,
                requestId: record.requestId,
                percent: 10,
                warningCodes: [] as string[],
            };
        },
        cancel(jobId: string) {
            if (!active || active.jobId !== jobId) return makeFailure('JOB_NOT_FOUND');
            active.phase = 'cancelled';
            return {
                ok: true as const,
                phase: 'cancelling',
                jobId: active.jobId,
                requestId: active.requestId,
                percent: 10,
                warningCodes: [] as string[],
            };
        },
        invalidate() {
            active = null;
        },
        completeActiveAsReady() {
            if (active) active.phase = 'ready';
        },
    };
    return port as never;
}

async function setupSession(opts: {
    points?: TrackPoint[];
    videoOverrides?: Record<string, unknown>;
    route?: string;
    withFiles?: boolean;
} = {}) {
    const router = makeTestRouter();
    await router.push(opts.route ?? '/');
    const files = useFilesStore();
    const settings = useSettingsStore();
    const sync = useSyncStore();
    const processing = useProcessingStore();
    const preview = useProjectPreview();

    if (opts.withFiles !== false) {
        files.videoFile = new File(['x'], `video-${CANARY}.mp4`);
        files.videoMeta = {
            duration: 30,
            width: 640,
            height: 360,
            fps: 25,
            codec: 'avc1',
            fileSize: 1000,
            fileName: `video-${CANARY}.mp4`,
            ...opts.videoOverrides,
        } as never;
        files.gpxFile = new File(['<gpx/>'], `track-${CANARY}.gpx`);
        files.gpxData = { name: CANARY, points: opts.points ?? makePoints(12), metadata: {} };
    }

    const jobs = makeFakeJobPort();
    const session = createProjectSession({ router, files, settings, sync, processing, preview, jobs });
    return { router, files, settings, sync, processing, preview, jobs, session };
}

async function inspectOk(session: ReturnType<typeof createProjectSession>) {
    const result = await session.dispatch('inspect_project', {});
    expect(result.ok).toBe(true);
    return result as Record<string, unknown> & { revision: string };
}

describe('WebMCP descriptors', () => {
    it('exposes exactly the seven tools with read-only reads only', () => {
        const descriptors = makeDescriptors();
        expect(descriptors.map((d) => d.name)).toEqual([...TOOL_NAMES]);
        const readOnly = descriptors.filter((d) => d.readOnlyHint).map((d) => d.name);
        expect(readOnly).toEqual(['inspect_project', 'list_overlay_templates']);
    });

    it('uses closed schemas with template and metric enums from shared maps', () => {
        const descriptors = makeDescriptors();
        for (const descriptor of descriptors) {
            expect(descriptor.inputSchema.type).toBe('object');
            expect(descriptor.inputSchema.additionalProperties).toBe(false);
            expect(descriptor.description.length).toBeGreaterThan(10);
        }
        const configure = descriptors.find((d) => d.name === 'configure_preview')!;
        const overlayProps = (configure.inputSchema.properties.overlay as Record<string, unknown>);
        const overlaySchema = overlayProps as { properties: { templateId: { enum: string[] }; metrics: { items: { enum: string[] } } } };
        expect(overlaySchema.properties.templateId.enum).toEqual(
            getAllTemplateMetadata().map((m) => m.id),
        );
        expect(overlaySchema.properties.metrics.items.enum).toContain('hr');
    });
});

describe('parseCall strict validation', () => {
    const revision = 'rev-1';

    it('normalizes start flags to false and -0 offset to 0', () => {
        const started = parseCall('start_export', { revision, requestId: 'run-1' });
        expect(started).toMatchObject({
            ok: true,
            allowPartial: false,
            allowSyncWarning: false,
            allowMissing: false,
        });

        const configured = parseCall('configure_preview', {
            revision,
            sync: { mode: 'offset', offsetSeconds: -0 },
        });
        expect(configured).toMatchObject({ ok: true });
        if (configured.ok && configured.name === 'configure_preview') {
            expect(Object.is(configured.sync?.mode === 'offset' ? configured.sync.offsetSeconds : 1, -0)).toBe(false);
        }
    });

    it.each([
        ['extra top-level key', 'inspect_project', { nope: 1 }],
        ['prototype key', 'inspect_project', JSON.parse('{"__proto__":{}}')],
        ['array payload', 'inspect_project', []],
        ['null payload', 'inspect_project', null],
        ['duplicate metrics', 'configure_preview', { revision, overlay: { templateId: 'horizon', metrics: ['hr', 'hr'] } }],
        ['unknown metric', 'configure_preview', { revision, overlay: { templateId: 'horizon', metrics: ['bogus'] } }],
        ['empty metrics', 'configure_preview', { revision, overlay: { templateId: 'horizon', metrics: [] } }],
        ['extra overlay key', 'configure_preview', { revision, overlay: { templateId: 'horizon', metrics: ['hr'], color: 'red' } }],
        ['NaN offset', 'configure_preview', { revision, sync: { mode: 'offset', offsetSeconds: Number.NaN } }],
        ['infinite offset', 'configure_preview', { revision, sync: { mode: 'offset', offsetSeconds: Infinity } }],
        ['string offset', 'configure_preview', { revision, sync: { mode: 'offset', offsetSeconds: '0' } }],
        ['auto with offset key', 'configure_preview', { revision, sync: { mode: 'auto', offsetSeconds: 1 } }],
        ['neither change group', 'configure_preview', { revision }],
        ['bad request id', 'start_export', { revision, requestId: 'has space!' }],
        ['non-boolean flag', 'start_export', { revision, requestId: 'r1', allowPartial: 'yes' }],
        ['missing revision', 'open_preview', {}],
        ['numeric job id', 'cancel_export', { jobId: 42 }],
    ])('rejects %s', (_label, tool, raw) => {
        const result = parseCall(tool, raw);
        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.code).toBe('INVALID_INPUT');
            expect(result.next).toBe('CHECK_SCHEMA');
        }
    });

    it('rejects guessed template ids as UNKNOWN_TEMPLATE', () => {
        const result = parseCall('configure_preview', {
            revision,
            overlay: { templateId: CANARY, metrics: ['hr'] },
        });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.code).toBe('UNKNOWN_TEMPLATE');
        expect(JSON.stringify(result)).not.toContain(CANARY);
    });

    it('maps every failure code to its stable next action', () => {
        expect(makeFailure('STALE_REVISION')).toEqual({ ok: false, code: 'STALE_REVISION', next: 'INSPECT_PROJECT' });
        expect(makeFailure('SYNC_WARNING').next).toBe('REVIEW_POLICY');
        expect(makeFailure('JOB_EXPIRED').next).toBe('OPEN_PROJECT');
        expect(makeFailure('PROCESSING_FAILED').next).toBe('USE_UI');
    });
});

describe('project session inspection', () => {
    beforeEach(() => setActivePinia(createPinia()));

    it('reports upload slots with selectors before files load', async () => {
        const { session } = await setupSession({ withFiles: false });
        const snapshot = await inspectOk(session);
        expect(snapshot.phase).toBe('upload');
        expect(snapshot.inputs).toEqual({
            video: '[data-agent-input="video"]',
            gpx: '[data-agent-input="gpx"]',
        });
        expect(snapshot.video).toMatchObject({ status: 'empty' });
        expect(snapshot.gpx).toMatchObject({ status: 'empty' });
    });

    it('reports a restored unowned result on the upload route with selectors', async () => {
        const { session, processing } = await setupSession({ withFiles: false });
        processing.resultBlob = new Blob(['x']);
        const snapshot = await inspectOk(session);
        expect(snapshot.phase).toBe('restored');
        expect(snapshot.inputs).toEqual({
            video: '[data-agent-input="video"]',
            gpx: '[data-agent-input="gpx"]',
        });
    });

    it('lists templates from the registry without custom', async () => {
        const { session } = await setupSession();
        const result = await session.dispatch('list_overlay_templates', {});
        expect(result.ok).toBe(true);
        if (result.ok) {
            const templates = result.templates as Array<Record<string, unknown>>;
            expect(templates.map((t) => t.id)).toEqual(getAllTemplateMetadata().map((m) => m.id));
            const horizon = templates.find((t) => t.id === 'horizon')!;
            expect(horizon.supported).toContain('hr');
            expect(horizon.supported).not.toContain('speed');
            expect(horizon.supportsPosition).toBe(false);
        }
    });

    it('never leaks canary strings through failures', async () => {
        const { session, sync, jobs } = await setupSession();
        sync.syncWarning = CANARY;
        jobs.throwOnInspect = true;
        const result = await session.dispatch('inspect_project', { jobId: 'job-x' });
        expect(result).toEqual({ ok: false, code: 'INTERNAL', next: 'USE_UI' });
        expect(JSON.stringify(result)).not.toContain(CANARY);
    });
});

describe('project session configure concurrency', () => {
    beforeEach(() => setActivePinia(createPinia()));

    async function setupPreviewReady() {
        const ctx = await setupSession();
        await ctx.preview.openPreview();
        await ctx.router.push('/preview');
        const snapshot = await inspectOk(ctx.session);
        return { ...ctx, revision: snapshot.revision };
    }

    it('rejects a stale edit after a UI toggle, including A→B→A', async () => {
        const { session, settings, revision } = await setupPreviewReady();

        settings.updateOverlayConfig({ showHr: false });
        const stale = await session.dispatch('configure_preview', {
            revision,
            overlay: { templateId: 'horizon', metrics: ['distance'] },
        });
        expect(stale).toMatchObject({ ok: false, code: 'STALE_REVISION' });

        // Toggle back to the original values: revision must still differ.
        settings.updateOverlayConfig({ showHr: true });
        const stillStale = await session.dispatch('configure_preview', {
            revision,
            overlay: { templateId: 'horizon', metrics: ['distance'] },
        });
        expect(stale.ok).toBe(false);
        expect(stillStale).toMatchObject({ ok: false, code: 'STALE_REVISION' });
    });

    it('commits exactly one of two competing edits', async () => {
        const { session, revision } = await setupPreviewReady();

        const first = session.dispatch('configure_preview', {
            revision,
            overlay: { templateId: 'horizon', metrics: ['hr'] },
        });
        const second = session.dispatch('configure_preview', {
            revision,
            overlay: { templateId: 'horizon', metrics: ['distance'] },
        });
        const [firstResult, secondResult] = await Promise.all([first, second]);
        expect(firstResult.ok).toBe(true);
        expect(secondResult).toMatchObject({ ok: false, code: 'STALE_REVISION' });
    });

    it('rotates the revision when preview initialization settles', async () => {
        const { session, preview } = await setupSession();
        const before = await inspectOk(session);

        const opened = await session.dispatch('open_preview', { revision: before.revision });
        expect(opened).toMatchObject({ ok: true, phase: 'opening' });
        await preview.openPreview();

        const after = await inspectOk(session);
        expect(after.phase).toBe('preview');
        expect(after.revision).not.toBe(before.revision);

        const stale = await session.dispatch('configure_preview', {
            revision: before.revision,
            overlay: { templateId: 'horizon', metrics: ['hr'] },
        });
        expect(stale).toMatchObject({ ok: false, code: 'STALE_REVISION' });
    });

    it('keeps the revision on a no-op edit', async () => {
        const { session, revision } = await setupPreviewReady();
        const snapshot = await inspectOk(session);
        const overlay = snapshot.overlay as { templateId: string; metrics: string[] };

        const result = await session.dispatch('configure_preview', {
            revision,
            overlay: { templateId: overlay.templateId, metrics: overlay.metrics },
        });
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.revision).toBe(revision);
    });

    it('preserves the revision when explicit auto reports the same diagnostic', async () => {
        const { session, revision } = await setupPreviewReady();
        const result = await session.dispatch('configure_preview', { revision, sync: { mode: 'auto' } });
        expect(result).toMatchObject({ ok: true, changed: false, revision, sync: { hasError: true } });
    });

    it('reports a change when auto clears an error at the same offset', async () => {
        const { session, preview, router, sync } = await setupSession({ videoOverrides: { startTime: new Date(0) } });
        await preview.openPreview();
        await router.push('/preview');
        sync.syncError = 'interrupted';
        const revision = session.revision();
        const result = await session.dispatch('configure_preview', { revision, sync: { mode: 'auto' } });
        expect(result).toMatchObject({ ok: true, changed: true, sync: { hasError: false } });
        expect(result.revision).not.toBe(revision);
    });

    it('duplicate open_preview is idempotent on the preview route', async () => {
        const { session, router, preview } = await setupPreviewReady();
        const snapshot = await inspectOk(session);
        const timeline = preview.timeline;

        const result = await session.dispatch('open_preview', { revision: snapshot.revision });
        expect(result).toMatchObject({ ok: true, phase: 'opening' });
        expect(router.currentRoute.value.name).toBe('preview');
        expect(preview.timeline).toBe(timeline);
    });

    it('reports an aborted preview navigation and keeps upload editable', async () => {
        const { session, router, settings } = await setupSession();
        router.beforeEach(() => false);
        const result = await session.dispatch('open_preview', { revision: session.revision() });
        expect(result).toMatchObject({ ok: false, code: 'INTERNAL' });
        expect(settings.isUploadScreen).toBe(true);
        expect((await inspectOk(session)).phase).toBe('upload');
    });

    it('reports opening while routing and rejects edits if the files change in transit', async () => {
        const { session, router, files } = await setupSession();
        router.beforeEach(() => { files.removeGpx(); });
        const pending = session.dispatch('open_preview', { revision: session.revision() });
        expect((await inspectOk(session)).phase).toBe('opening');
        expect(await pending).toMatchObject({ ok: false, code: 'STALE_REVISION' });
        expect(router.currentRoute.value.name).toBe('upload');
    });

    it('expires the inspected revision if the sync policy changes without an offset change', async () => {
        const { session, revision, sync } = await setupPreviewReady();
        sync.syncError = 'unable to align';
        expect(await session.dispatch('configure_preview', {
            revision, sync: { mode: 'offset', offsetSeconds: 1 },
        })).toMatchObject({ code: 'STALE_REVISION' });
    });

    it('failed routing surfaces INTERNAL without crashing', async () => {
        const { session, router } = await setupSession();
        const snapshot = await inspectOk(session);
        router.beforeEach((to) => {
            if (to.path === '/preview') throw new Error(CANARY);
        });

        const result = await session.dispatch('open_preview', { revision: snapshot.revision });
        expect(result).toMatchObject({ ok: false, code: 'INTERNAL', next: 'USE_UI' });
        expect(JSON.stringify(result)).not.toContain(CANARY);
    });
});

describe('project session export preflight', () => {
    beforeEach(() => setActivePinia(createPinia()));

    async function setupStart(opts: {
        points?: TrackPoint[];
        videoOverrides?: Record<string, unknown>;
        manualOffset?: number;
    } = {}) {
        const ctx = await setupSession({
            points: opts.points,
            videoOverrides: { startTime: new Date(0), ...opts.videoOverrides },
        });
        await ctx.preview.openPreview();
        await ctx.router.push('/preview');
        if (opts.manualOffset !== undefined) ctx.sync.setManualOffset(opts.manualOffset);
        const snapshot = await inspectOk(ctx.session);
        return { ...ctx, revision: snapshot.revision };
    }

    it('starts a job and replays the same request before revision checks', async () => {
        const { session, jobs, revision } = await setupStart();
        const input = { revision, requestId: 'run-01' };

        const started = await session.dispatch('start_export', input);
        expect(started).toMatchObject({ ok: true, phase: 'starting' });
        const jobId = started.ok ? started.jobId : '';

        const replayed = await session.dispatch('start_export', input);
        expect(replayed).toMatchObject({ ok: true, jobId, phase: 'starting' });
        expect(jobs.startCalls).toBe(1);

        const conflict = await session.dispatch('start_export', {
            revision,
            requestId: 'run-01',
            allowPartial: true,
        });
        expect(conflict).toMatchObject({ ok: false, code: 'REQUEST_CONFLICT' });
        expect(jobs.startCalls).toBe(1);
    });

    it('requires allowMissing for absent enabled metrics independently', async () => {
        const { session, revision } = await setupStart({
            points: makePoints(12, { hr: false }),
        });
        expect(await session.dispatch('configure_preview', {
            revision,
            overlay: { templateId: 'horizon', metrics: ['hr', 'distance'] },
        })).toMatchObject({ ok: true });
        const fresh = await inspectOk(session);

        const blocked = await session.dispatch('start_export', {
            revision: fresh.revision,
            requestId: 'miss-1',
        });
        expect(blocked).toMatchObject({ ok: false, code: 'MISSING_METRICS', metrics: ['hr'] });

        const allowed = await session.dispatch('start_export', {
            revision: fresh.revision,
            requestId: 'miss-2',
            allowMissing: true,
        });
        expect(allowed.ok).toBe(true);
    });

    it('requires allowPartial beyond one frame of shortfall', async () => {
        // Video 30 s, track span 55 s at offset 40 -> coverage 15 s.
        const { session } = await setupStart({ manualOffset: 40 });
        const fresh = await inspectOk(session);
        const blocked = await session.dispatch('start_export', {
            revision: fresh.revision,
            requestId: 'part-1',
        });
        expect(blocked).toMatchObject({ ok: false, code: 'PARTIAL_COVERAGE' });
    });

    it('does not require allowPartial within one frame of shortfall', async () => {
        // fps 25 -> one frame 40 ms. Video 20 s, span 19.96 s at offset 0.
        const points = makePoints(5, { intervalMs: 4_990 });
        const { session } = await setupStart({
            points,
            videoOverrides: { duration: 20 },
            manualOffset: 0,
        });
        const fresh = await inspectOk(session);
        expect(fresh.sync).toMatchObject({ coverageSeconds: 19.96 });

        const started = await session.dispatch('start_export', {
            revision: fresh.revision,
            requestId: 'frame-1',
        });
        expect(started.ok).toBe(true);
    });

    it('requires allowSyncWarning for current auto warnings only', async () => {
        const { session } = await setupStart({
            videoOverrides: { gps: { lat: 10, lon: 10 } },
        });
        const fresh = await inspectOk(session);
        expect(fresh.sync).toMatchObject({ hasWarning: true });

        const blocked = await session.dispatch('start_export', {
            revision: fresh.revision,
            requestId: 'warn-1',
        });
        expect(blocked).toMatchObject({ ok: false, code: 'SYNC_WARNING' });

        // An explicit manual offset supersedes the historical warning.
        const after = await inspectOk(session);
        await session.dispatch('configure_preview', {
            revision: after.revision,
            sync: { mode: 'offset', offsetSeconds: 0 },
        });
        const fresh2 = await inspectOk(session);
        const allowed = await session.dispatch('start_export', {
            revision: fresh2.revision,
            requestId: 'warn-2',
        });
        expect(allowed.ok).toBe(true);
    });

    it('no allow flag bypasses zero overlap or a failed sync', async () => {
        const zero = await setupStart({ manualOffset: 999 });
        const freshZero = await inspectOk(zero.session);
        const noOverlap = await zero.session.dispatch('start_export', {
            revision: freshZero.revision,
            requestId: 'zero-1',
            allowPartial: true,
            allowSyncWarning: true,
            allowMissing: true,
        });
        expect(noOverlap).toMatchObject({ ok: false, code: 'NO_OVERLAP' });

        setActivePinia(createPinia());
        const failed = await setupStart({ videoOverrides: { startTime: undefined, gps: undefined } });
        const freshFailed = await inspectOk(failed.session);
        expect(freshFailed.sync).toMatchObject({ hasError: true });
        const syncRequired = await failed.session.dispatch('start_export', {
            revision: freshFailed.revision,
            requestId: 'fail-1',
            allowPartial: true,
            allowSyncWarning: true,
            allowMissing: true,
        });
        expect(syncRequired).toMatchObject({ ok: false, code: 'SYNC_REQUIRED' });
    });

    it('blocks export for a custom current template and a one-point track', async () => {
        const custom = await setupStart();
        custom.settings.saveAsCustomTemplate();
        const freshCustom = await inspectOk(custom.session);
        expect(freshCustom.overlay).toBeNull();
        const customStart = await custom.session.dispatch('start_export', {
            revision: freshCustom.revision,
            requestId: 'cust-1',
        });
        expect(customStart).toMatchObject({ ok: false, code: 'UNKNOWN_TEMPLATE' });

        setActivePinia(createPinia());
        const onePoint = await setupStart({ points: makePoints(1) });
        const freshOne = await inspectOk(onePoint.session);
        const trackStart = await onePoint.session.dispatch('start_export', {
            revision: freshOne.revision,
            requestId: 'one-1',
        });
        expect(trackStart).toMatchObject({ ok: false, code: 'TRACK_INVALID' });
    });

    it('cancel delegates to the job owner and returns cancelling', async () => {
        const { session, revision } = await setupStart();
        const started = await session.dispatch('start_export', { revision, requestId: 'cancel-1' });
        const jobId = started.ok ? started.jobId : '';

        const cancelled = await session.dispatch('cancel_export', { jobId });
        expect(cancelled).toMatchObject({ ok: true, jobId, phase: 'cancelling' });

        const unknown = await session.dispatch('cancel_export', { jobId: 'nope' });
        expect(unknown).toMatchObject({ ok: false, code: 'JOB_NOT_FOUND' });
    });
});
