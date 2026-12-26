import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import type { TrackPoint } from '../core/types';
import { getTemplateConfig } from '../modules/templates';
import {
    coverageSeconds,
    validateOverlayChoice,
    buildOverlay,
    enabledMetrics,
} from '../modules/previewSettings';
import { useFilesStore } from '../stores/filesStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useSyncStore } from '../stores/syncStore';
import { useProjectPreview } from '../composables/useProjectPreview';

function makePoints(count = 4, overrides: Partial<TrackPoint> = {}): TrackPoint[] {
    // Dense 5 s samples at ~3 m/s so pace profiles produce finite values.
    return Array.from({ length: count }, (_, i) => ({
        lat: i * (15 / 111_320),
        lon: 0,
        ele: 100 + i * 2,
        time: new Date(i * 5_000),
        hr: 140 + i,
        ...overrides,
    }));
}

function seedFiles(points: TrackPoint[], videoOverrides: Record<string, unknown> = {}) {
    const files = useFilesStore();
    files.videoFile = new File(['x'], 'video.mp4', { type: 'video/mp4' });
    files.videoMeta = {
        duration: 120,
        width: 1280,
        height: 720,
        fps: 30,
        codec: 'avc1',
        fileSize: 1000,
        fileName: 'video.mp4',
        ...videoOverrides,
    } as never;
    files.gpxFile = new File(['<gpx/>'], 'track.gpx');
    files.gpxData = { name: 'Track', points, metadata: {} };
    return files;
}

describe('coverageSeconds', () => {
    it('matches the spec examples', () => {
        expect(coverageSeconds(10, 12, 2)).toBe(10);
        expect(coverageSeconds(10, 12, -2)).toBe(8);
        expect(coverageSeconds(10, 12, 12)).toBe(0);
    });

    it('clamps negative spans to zero', () => {
        expect(coverageSeconds(10, -5, 0)).toBe(0);
        expect(coverageSeconds(10, 12, -20)).toBe(0);
    });
});

describe('overlay choice validation and building', () => {
    beforeEach(() => setActivePinia(createPinia()));

    it('rejects unsupported metrics for Horizon without falling back', () => {
        const result = validateOverlayChoice({
            templateId: 'horizon',
            metrics: ['hr', 'speed'],
        });
        expect(result).toEqual({
            ok: false,
            code: 'UNSUPPORTED_METRICS',
            metrics: ['speed'],
        });
    });

    it('rejects a choice missing a required metric', () => {
        const result = validateOverlayChoice({
            templateId: 'minimal-ring',
            metrics: ['hr'],
        });
        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.code).toBe('REQUIRED_METRICS');
            expect(result.metrics).toEqual(['pace']);
        }
    });

    it('rejects custom and unknown templates', () => {
        expect(validateOverlayChoice({ templateId: 'custom', metrics: ['hr'] }).ok).toBe(false);
        const unknown = validateOverlayChoice({ templateId: 'nope', metrics: ['hr'] });
        expect(unknown.ok).toBe(false);
        if (!unknown.ok) expect(unknown.code).toBe('UNKNOWN_TEMPLATE');
    });

    it('rejects position for templates that do not support it', () => {
        const result = validateOverlayChoice({
            templateId: 'horizon',
            metrics: ['hr'],
            position: 'top-left',
        });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.code).toBe('UNSUPPORTED_POSITION');
    });

    it('rejects a malformed metrics payload without throwing', () => {
        expect(validateOverlayChoice({
            templateId: 'horizon',
            metrics: null as never,
        })).toEqual({ ok: false, code: 'INVALID_INPUT' });
    });

    it('buildOverlay applies the exact enabled set and reuses template defaults on switch', () => {
        const current = getTemplateConfig('horizon');
        const next = buildOverlay(current, {
            templateId: 'minimal-ring',
            metrics: ['pace', 'distance'],
        });

        expect(next.templateId).toBe('minimal-ring');
        expect(enabledMetrics(next)).toEqual(['pace', 'distance']);
        expect(next.fontFamily).toBe(getTemplateConfig('minimal-ring').fontFamily);
    });

    it('buildOverlay keeps unrelated style on the same template', () => {
        const current = { ...getTemplateConfig('horizon'), textColor: '#123456' };
        const next = buildOverlay(current, {
            templateId: 'horizon',
            metrics: ['hr'],
        });

        expect(next.textColor).toBe('#123456');
        expect(enabledMetrics(next)).toEqual(['hr']);
    });

    it('generates every selectable template case from registry metadata', async () => {
        const { getAllTemplateMetadata } = await import('../modules/templates');
        for (const meta of getAllTemplateMetadata()) {
            const result = validateOverlayChoice({
                templateId: meta.id,
                metrics: [...meta.capabilities.requiredMetrics],
            });
            // Empty metrics are invalid input, but required-only choices validate.
            if (meta.capabilities.requiredMetrics.length > 0) {
                expect(result.ok, meta.id).toBe(true);
            }
        }
    });
});

describe('useProjectPreview shared operations', () => {
    beforeEach(() => setActivePinia(createPinia()));

    it('prepares the timeline once and reuses it across inspectors', async () => {
        seedFiles(makePoints(12));
        const preview = useProjectPreview();

        await preview.openPreview();
        const firstTimeline = preview.timeline;
        const snapshot = preview.inspectPreview();

        expect(firstTimeline).not.toBeNull();
        expect(preview.inspectPreview()).toEqual(snapshot);
        await preview.openPreview();
        expect(preview.timeline).toBe(firstTimeline);
        expect(snapshot.video).toEqual({
            durationSeconds: 120,
            width: 1280,
            height: 720,
        });
        expect(snapshot.present).toContain('hr');
        expect(snapshot.present).toContain('pace');
        expect(snapshot.missing).not.toContain('hr');
        expect(snapshot.trackSeconds).toBe(55);
    });

    it('treats zero sensor values as present and reports absent power', async () => {
        seedFiles(makePoints(12, { hr: 0, power: undefined, ele: undefined }));
        const preview = useProjectPreview();
        await preview.openPreview();

        const configured = preview.configurePreview({
            overlay: { templateId: 'trail-run', metrics: ['pace', 'elevation'] },
        });
        expect(configured.ok).toBe(true);

        const snapshot = preview.inspectPreview();
        expect(snapshot.present).toContain('hr');
        expect(snapshot.missing).toEqual(['elevation']);
        expect(snapshot.powerSource).toBe('absent');
    });

    it('reports recorded and estimated power provenance', async () => {
        seedFiles(makePoints(3, { power: 200 }));
        const preview = useProjectPreview();
        await preview.openPreview();
        expect(preview.inspectPreview().powerSource).toBe('recorded');

        setActivePinia(createPinia());
        seedFiles(makePoints(4));
        useSettingsStore().setRunnerWeight(70);
        const estimated = useProjectPreview();
        await estimated.openPreview();
        expect(estimated.inspectPreview().powerSource).toBe('estimated');
    });

    it('configurePreview applies overlay and sync atomically', async () => {
        seedFiles(makePoints());
        const settings = useSettingsStore();
        const sync = useSyncStore();
        const preview = useProjectPreview();
        await preview.openPreview();

        sync.setManualOffset(7);
        const beforeOverlay = { ...settings.overlayConfig };

        const rejected = preview.configurePreview({
            overlay: { templateId: 'horizon', metrics: ['speed'] },
            sync: { mode: 'offset', offsetSeconds: 3 },
        });
        expect(rejected.ok).toBe(false);
        expect(settings.overlayConfig).toEqual(beforeOverlay);
        expect(sync.offsetSeconds).toBe(7);

        const applied = preview.configurePreview({
            overlay: { templateId: 'horizon', metrics: ['hr', 'distance'] },
            sync: { mode: 'offset', offsetSeconds: 0 },
        });
        expect(applied.ok).toBe(true);
        if (applied.ok) {
            expect(applied.changed).toBe(true);
            expect(applied.snapshot.overlay).toEqual({
                templateId: 'horizon',
                metrics: ['hr', 'distance'],
            });
            expect(applied.snapshot.sync).toMatchObject({
                mode: 'manual',
                offsetSeconds: 0,
            });
        }

        const noop = preview.configurePreview({
            overlay: { templateId: 'horizon', metrics: ['hr', 'distance'] },
            sync: { mode: 'offset', offsetSeconds: 0 },
        });
        expect(noop.ok).toBe(true);
        if (noop.ok) expect(noop.changed).toBe(false);
    });

    it('rejects a nonfinite manual offset without touching either store', async () => {
        seedFiles(makePoints());
        const sync = useSyncStore();
        const preview = useProjectPreview();
        await preview.openPreview();

        const result = preview.configurePreview({
            sync: { mode: 'offset', offsetSeconds: Number.NaN },
        });
        expect(result.ok).toBe(false);
        expect(sync.offsetSeconds).toBe(0);
    });

    it('explicit auto reruns sync and replaces a manual choice', async () => {
        seedFiles(makePoints(), { startTime: new Date(0) });
        const sync = useSyncStore();
        const preview = useProjectPreview();
        await preview.openPreview();

        sync.setManualOffset(42);
        expect(sync.manualOverrideActive).toBe(true);

        const result = preview.configurePreview({ sync: { mode: 'auto' } });
        expect(result.ok).toBe(true);
        if (result.ok) {
            expect(result.snapshot.sync).toMatchObject({
                mode: 'auto',
                offsetSeconds: 0,
                hasError: false,
            });
        }
        expect(sync.manualOverrideActive).toBe(false);
    });

    it('failed explicit auto stays visible as an error, not a silent zero', async () => {
        seedFiles(makePoints());
        const sync = useSyncStore();
        const preview = useProjectPreview();
        await preview.openPreview();

        sync.setManualOffset(5);
        const result = preview.configurePreview({ sync: { mode: 'auto' } });
        expect(result.ok).toBe(true);
        if (result.ok) {
            expect(result.snapshot.sync.hasError).toBe(true);
            expect(result.snapshot.sync.mode).toBe('auto');
        }
    });

    it('weak GPS produces a current auto warning that manual control supersedes', async () => {
        seedFiles(makePoints(), {
            startTime: new Date(0),
            gps: { lat: 10, lon: 10 },
        });
        const sync = useSyncStore();
        const preview = useProjectPreview();
        await preview.openPreview();

        expect(preview.inspectPreview().sync.hasWarning).toBe(true);

        sync.setManualOffset(0);
        expect(preview.inspectPreview().sync.hasWarning).toBe(false);
        expect(preview.inspectPreview().sync.mode).toBe('manual');
    });

    it('one-point tracks have no usable span for manual alignment', async () => {
        seedFiles(makePoints(1));
        const preview = useProjectPreview();
        await preview.openPreview();

        expect(preview.inspectPreview().trackSeconds).toBe(0);
        const result = preview.configurePreview({
            sync: { mode: 'offset', offsetSeconds: 0 },
        });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.code).toBe('NO_OVERLAP');
    });

    it('keeps manual sync across weight edits but never applies it to a new pair', async () => {
        const files = seedFiles(makePoints(), { startTime: new Date(0) });
        const preview = useProjectPreview();
        await preview.openPreview();
        useSyncStore().setManualOffset(7);
        useSettingsStore().setRunnerWeight(70);
        await preview.openPreview();
        expect(preview.inspectPreview().sync).toMatchObject({ mode: 'manual', offsetSeconds: 7 });

        files.gpxFile = new File(['<gpx/>'], 'new.gpx');
        files.gpxData = { name: 'New', points: makePoints(8), metadata: {} };
        await preview.openPreview();
        expect(preview.inspectPreview().sync).toMatchObject({ mode: 'auto', offsetSeconds: 0 });
    });

    it('rejects invalid interior timestamps even when the endpoints are valid', async () => {
        const points = makePoints();
        points[1]!.time = new Date(NaN);
        seedFiles(points);
        expect(useProjectPreview().trackSeconds).toBe(0);
    });

    it('clearing inputs clears the prepared timeline', async () => {
        const files = seedFiles(makePoints());
        const preview = useProjectPreview();
        await preview.openPreview();
        expect(preview.timeline).not.toBeNull();

        files.reset();
        expect(preview.timeline).toBeNull();
        expect(preview.isReady).toBe(false);
    });

    it('stays not ready when inputs are replaced while auto-sync is pending', async () => {
        const files = seedFiles(makePoints());
        const sync = useSyncStore();
        let releaseAutoSync!: () => void;
        const autoSyncGate = new Promise<void>((resolve) => {
            releaseAutoSync = resolve;
        });
        const spy = vi.spyOn(sync, 'performAutoSync').mockImplementation(async () => {
            await autoSyncGate;
        });

        const preview = useProjectPreview();
        const opening = preview.openPreview();
        expect(preview.isOpening).toBe(true);

        files.gpxData = { name: 'Replacement', points: makePoints(6), metadata: {} };
        expect(preview.timeline).toBeNull();
        releaseAutoSync();
        await opening;

        expect(preview.isReady).toBe(false);
        expect(preview.isOpening).toBe(false);
        expect(preview.timeline).toBeNull();
        spy.mockRestore();
    });
});
