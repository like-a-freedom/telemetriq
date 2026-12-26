import { watch } from 'vue';
import type { Router } from 'vue-router';
import type {
    ExtendedOverlayConfig,
    TrackPoint,
    VideoMeta,
} from '../../core/types';
import { getAllTemplateMetadata } from '../templates';
import { preparePointsWithPower } from '../telemetry/powerEstimator';
import { trackSpanSeconds } from '../previewSettings';
import type { PreviewSnapshot } from '../previewSettings';
import { makeFailure, parseCall } from './contract';
import type { ToolFailure, ToolName, ValidatedCall } from './contract';
import { useFilesStore } from '../../stores/filesStore';
import { useProcessingStore } from '../../stores/processingStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useSyncStore } from '../../stores/syncStore';
import { useProjectPreviewStore } from '../../composables/useProjectPreview';

type FilesStore = ReturnType<typeof useFilesStore>;
type SettingsStore = ReturnType<typeof useSettingsStore>;
type SyncStore = ReturnType<typeof useSyncStore>;
type ProcessingStore = ReturnType<typeof useProcessingStore>;
type PreviewStore = ReturnType<typeof useProjectPreviewStore>;

export type NormalizedStartInput = {
    requestId: string;
    allowPartial: boolean;
    allowSyncWarning: boolean;
    allowMissing: boolean;
};

/** Immutable snapshot captured at export acceptance (R7). */
export interface ExportSnapshot {
    overlayConfig: ExtendedOverlayConfig;
    syncOffsetSeconds: number;
    videoFile: File;
    /** Power-prepared points (native array copied; never the store array). */
    gpxPoints: TrackPoint[];
    runnerWeightKg: number | null;
    videoMeta: VideoMeta;
}

export type JobPhase =
    | 'opening'
    | 'starting'
    | 'processing'
    | 'paused'
    | 'finalizing'
    | 'cancelling'
    | 'ready'
    | 'failed'
    | 'cancelled';

export interface JobInspection {
    ok: true;
    phase: JobPhase | string;
    jobId: string;
    requestId: string;
    percent: number;
    processingPhase?: string;
    warningCodes: string[];
    bytes?: number;
    mime?: string;
    code?: string;
    next?: string;
}

export type JobReceipt = { ok: true; jobId: string; phase: 'starting' };

/**
 * Port to the single export owner (T4). The session never owns processing;
 * it only sequences replay → busy → revision → preflight → owner.start.
 */
export interface JobPort {
    currentJobId(): string | null;
    hasActiveJob(): boolean;
    lookupReplay(
        requestId: string,
        flagsKey: string,
    ): { jobId: string } | ToolFailure | null;
    start(snapshot: ExportSnapshot, input: NormalizedStartInput): JobReceipt | ToolFailure;
    inspect(jobId?: string): JobInspection | ToolFailure;
    cancel(jobId: string): JobInspection | ToolFailure;
    invalidate(): void;
    prepareDownloadUrl?(jobId: string): { url: string; bytes: number } | ToolFailure;
}

export interface ProjectSessionDeps {
    router: Router;
    files: FilesStore;
    settings: SettingsStore;
    sync: SyncStore;
    processing: ProcessingStore;
    preview: PreviewStore;
    jobs: JobPort | null;
}

export interface ProjectSession {
    dispatch(name: ToolName | string, raw: unknown): Promise<Record<string, unknown>>;
    preflight(input: NormalizedStartInput): ExportSnapshot | ToolFailure;
    revision(): string;
    dispose(): void;
}

const VIDEO_INPUT_SELECTOR = '[data-agent-input="video"]';
const GPX_INPUT_SELECTOR = '[data-agent-input="gpx"]';

function newSessionId(): string {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return uuid;
    return `id-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
}

const ONE_FRAME_EPSILON = 1e-9;

export function flagsKey(input: NormalizedStartInput): string {
    return JSON.stringify([input.allowPartial, input.allowSyncWarning, input.allowMissing]);
}

/**
 * Capture the immutable export snapshot from current stores (R7). Shared by
 * agent preflight and the UI start button so both freeze identical inputs.
 * The offset argument overrides the stored sync offset when provided (the
 * agent preflight always passes the current value explicitly).
 */
export function captureExportSnapshot(
    files: FilesStore,
    settings: SettingsStore,
    syncOffsetSeconds: number,
): ExportSnapshot | null {
    if (!files.videoFile || !files.videoMeta || !files.gpxData) return null;

    const preparedPoints = preparePointsWithPower(
        files.gpxData.points,
        settings.runnerWeightKg,
    );
    const snapshot: ExportSnapshot = {
        overlayConfig: { ...settings.overlayConfig },
        syncOffsetSeconds: Number.isFinite(syncOffsetSeconds) ? syncOffsetSeconds : 0,
        videoFile: files.videoFile,
        gpxPoints: [...preparedPoints],
        runnerWeightKg: settings.runnerWeightKg,
        videoMeta: {
            ...files.videoMeta,
            ...(files.videoMeta.startTime ? { startTime: files.videoMeta.startTime } : {}),
            ...(files.videoMeta.gps ? { gps: { ...files.videoMeta.gps } } : {}),
        },
    };
    Object.freeze(snapshot.overlayConfig);
    Object.freeze(snapshot.gpxPoints);
    Object.freeze(snapshot.videoMeta);
    return Object.freeze(snapshot);
}

export function createProjectSession(deps: ProjectSessionDeps): ProjectSession {
    const { router, files, settings, sync, processing, preview, jobs } = deps;

    let revision = newSessionId();
    const fileIds = new WeakMap<object, number>();
    let nextFileId = 1;
    const idFor = (value: unknown): number => {
        if (typeof value !== 'object' || value === null) return 0;
        let id = fileIds.get(value);
        if (id === undefined) {
            id = nextFileId;
            nextFileId += 1;
            fileIds.set(value, id);
        }
        return id;
    };

    // Synchronous invalidation: any editable-state change rotates the
    // revision immediately, so a stale agent edit can never commit.
    const stopWatching = watch(
        () => [
            idFor(files.videoFile),
            idFor(files.gpxFile),
            files.videoFileStatus,
            files.gpxFileStatus,
            settings.overlayConfig.templateId,
            settings.overlayConfig.showHr,
            settings.overlayConfig.showPace,
            settings.overlayConfig.showDistance,
            settings.overlayConfig.showTime,
            settings.overlayConfig.showSpeed,
            settings.overlayConfig.showGrade,
            settings.overlayConfig.showElevation,
            settings.overlayConfig.showCadence,
            settings.overlayConfig.showPower,
            settings.overlayConfig.position,
            settings.runnerWeightKg,
            sync.offsetSeconds,
            sync.isAutoSynced,
            sync.manualOverrideActive,
        ].join('|'),
        () => {
            revision = newSessionId();
        },
        { flush: 'sync' },
    );

    // Preview initialization and invalidation change the editable lifecycle
    // state; a revision obtained before it settled must not be reusable.
    const stopPreviewWatching = watch(
        () => [preview.isOpening, preview.isReady] as const,
        () => {
            revision = newSessionId();
        },
        { flush: 'sync' },
    );

    const routeName = (): string | undefined => {
        const name = router.currentRoute.value.name;
        return typeof name === 'string' ? name : undefined;
    };

    const isPreviewRoute = (): boolean =>
        routeName() === 'preview' || (!routeName() && settings.isPreviewScreen);

    const stale = (): ToolFailure => makeFailure('STALE_REVISION');
    const checkRevision = (candidate: string): ToolFailure | null =>
        candidate === revision ? null : stale();

    function uploadFields() {
        const video: Record<string, unknown> = { status: files.videoFileStatus };
        if (files.videoFileStatus === 'valid' && files.videoMeta) {
            video.durationSeconds = files.videoMeta.duration;
            video.width = files.videoMeta.width;
            video.height = files.videoMeta.height;
        }
        if (files.videoFileStatus === 'invalid') video.code = 'FILE_INVALID';

        const gpx: Record<string, unknown> = { status: files.gpxFileStatus };
        if (files.gpxFileStatus === 'valid') gpx.trackSeconds = preview.trackSeconds;
        if (files.gpxFileStatus === 'invalid') gpx.code = 'TRACK_INVALID';

        return {
            revision,
            video,
            gpx,
            inputs: { video: VIDEO_INPUT_SELECTOR, gpx: GPX_INPUT_SELECTOR },
        };
    }

    function isRestoredUnowned(): boolean {
        return processing.hasResult && !files.isReady && !jobs?.currentJobId();
    }

    function inspectProject(call: Extract<ValidatedCall, { name: 'inspect_project' }>) {
        if (call.jobId !== undefined) {
            if (!jobs) return makeFailure('JOB_NOT_FOUND');
            return jobs.inspect(call.jobId);
        }

        const jobId = jobs?.currentJobId() ?? null;
        if (jobs && jobId) {
            const job = jobs.inspect(jobId);
            if (job.ok) {
                const active = ['starting', 'processing', 'paused', 'finalizing', 'cancelling'].includes(job.phase);
                if (active || routeName() === 'processing' || routeName() === 'result') {
                    return job;
                }
                // Terminal failed/cancelled jobs fall through to the
                // editable preview once remounted; ready jobs on the
                // preview route also yield to the preview inspection.
            }
        }

        if (isRestoredUnowned()) {
            if (routeName() === 'upload' || (!routeName() && settings.isUploadScreen)) {
                return { ok: true, phase: 'restored', ...uploadFields() };
            }
            if (routeName() === 'result') {
                return { ok: true, phase: 'restored', revision };
            }
        }

        if (isPreviewRoute()) {
            if (preview.isOpening || !preview.isReady) {
                return { ok: true, phase: 'opening', revision };
            }
            const snapshot: PreviewSnapshot = preview.inspectPreview();
            return { ok: true, phase: 'preview', revision, ...snapshot };
        }

        if (routeName() === 'processing') {
            return { ok: true, phase: 'opening', revision };
        }

        return { ok: true, phase: 'upload', ...uploadFields() };
    }

    function listTemplates() {
        return {
            ok: true,
            templates: getAllTemplateMetadata().map((meta) => ({
                id: meta.id,
                name: meta.name,
                description: meta.description,
                supported: [...meta.capabilities.supportedMetrics],
                required: [...meta.capabilities.requiredMetrics],
                supportsPosition: meta.capabilities.supportsPosition,
            })),
        };
    }

    async function openPreview(call: Extract<ValidatedCall, { name: 'open_preview' }>) {
        if (jobs?.hasActiveJob()) return makeFailure('BUSY');
        if (isPreviewRoute()) {
            // Duplicate open is idempotent: never navigate or re-prepare twice.
            return { ok: true, phase: 'opening' };
        }
        const name = routeName();
        if (name !== undefined && name !== 'upload') return makeFailure('WRONG_PHASE');
        if (!files.isReady) return makeFailure('NOT_READY');
        const staleFailure = checkRevision(call.revision);
        if (staleFailure) return staleFailure;

        processing.reset();
        settings.setScreen('preview');
        void preview.openPreview();
        await router.push('/preview');
        return { ok: true, phase: 'opening' };
    }

    function configurePreview(call: Extract<ValidatedCall, { name: 'configure_preview' }>) {
        if (jobs?.hasActiveJob()) return makeFailure('BUSY');
        if (!isPreviewRoute()) return makeFailure('WRONG_PHASE');
        if (preview.isOpening || !preview.isReady) return makeFailure('NOT_READY');
        const staleFailure = checkRevision(call.revision);
        if (staleFailure) return staleFailure;

        const result = preview.configurePreview({
            ...(call.overlay ? { overlay: call.overlay } : {}),
            ...(call.sync ? { sync: call.sync } : {}),
        });
        if (!result.ok) {
            return makeFailure(
                (['INVALID_INPUT', 'UNKNOWN_TEMPLATE', 'UNSUPPORTED_METRICS', 'REQUIRED_METRICS', 'UNSUPPORTED_POSITION', 'NO_OVERLAP'] as const).includes(result.code as never)
                    ? (result.code as ToolFailure['code'])
                    : 'INVALID_INPUT',
                result.metrics,
            );
        }
        return {
            ok: true,
            changed: result.changed,
            revision,
            phase: 'preview',
            ...result.snapshot,
        };
    }

    function preflight(input: NormalizedStartInput): ExportSnapshot | ToolFailure {
        if (!isPreviewRoute()) return makeFailure('WRONG_PHASE');
        if (preview.isOpening || !preview.isReady) return makeFailure('NOT_READY');

        const snapshot = preview.inspectPreview();
        if (!snapshot.overlay) return makeFailure('UNKNOWN_TEMPLATE');

        const points = files.gpxData?.points ?? [];
        if (points.length < 2 || trackSpanSeconds(points) <= 0) {
            return makeFailure('TRACK_INVALID');
        }

        const resolved = snapshot.sync.mode === 'manual' || snapshot.sync.autoSynced;
        if (!resolved || snapshot.sync.hasError) return makeFailure('SYNC_REQUIRED');

        const coverage = snapshot.sync.coverageSeconds;
        if (coverage <= 0) return makeFailure('NO_OVERLAP');

        if (snapshot.sync.hasWarning && !input.allowSyncWarning) {
            return makeFailure('SYNC_WARNING');
        }

        const fps = files.videoMeta?.fps ?? 0;
        const tolerance = fps > 0 ? 1 / fps : 0;
        const shortfall = (files.videoMeta?.duration ?? 0) - coverage;
        if (shortfall > tolerance + ONE_FRAME_EPSILON && !input.allowPartial) {
            return makeFailure('PARTIAL_COVERAGE');
        }

        if (snapshot.missing.length > 0 && !input.allowMissing) {
            return makeFailure('MISSING_METRICS', snapshot.missing);
        }

        const exportSnapshot = captureExportSnapshot(files, settings, sync.offsetSeconds);
        if (!exportSnapshot) return makeFailure('NOT_READY');
        return exportSnapshot;
    }

    async function startExport(call: Extract<ValidatedCall, { name: 'start_export' }>) {
        if (!jobs) return makeFailure('INTERNAL');
        const normalized: NormalizedStartInput = {
            requestId: call.requestId,
            allowPartial: call.allowPartial,
            allowSyncWarning: call.allowSyncWarning,
            allowMissing: call.allowMissing,
        };

        // Replay precedes revision and busy checks (R9 order).
        const replay = jobs.lookupReplay(normalized.requestId, flagsKey(normalized));
        if (replay) {
            if ('ok' in replay && replay.ok === false) return replay;
            const inspected = jobs.inspect((replay as { jobId: string }).jobId);
            if (!inspected.ok) return inspected;
            return { ok: true, jobId: inspected.jobId, phase: inspected.phase };
        }

        if (jobs.hasActiveJob()) return makeFailure('BUSY');

        const staleFailure = checkRevision(call.revision);
        if (staleFailure) return staleFailure;

        const snapshot = preflight(normalized);
        if ('ok' in snapshot && snapshot.ok === false) return snapshot;

        return jobs.start(snapshot as ExportSnapshot, normalized);
    }

    function cancelExport(call: Extract<ValidatedCall, { name: 'cancel_export' }>) {
        if (!jobs) return makeFailure('JOB_NOT_FOUND');
        const result = jobs.cancel(call.jobId);
        if (!result.ok) return result;
        return { ok: true, jobId: result.jobId, phase: result.phase };
    }

    async function prepareDownload(call: Extract<ValidatedCall, { name: 'prepare_download' }>) {
        if (!jobs?.prepareDownloadUrl) return makeFailure('RESULT_UNAVAILABLE');

        const prepared = jobs.prepareDownloadUrl(call.jobId);
        if (!('url' in prepared)) return prepared;

        if (routeName() !== 'result') {
            await router.push('/result');
        }

        // Recheck identity after navigation before handing out the link.
        const confirmed = jobs.prepareDownloadUrl(call.jobId);
        if (!('url' in confirmed)) return confirmed;

        const selector = `[data-agent-download="${call.jobId}"]`;
        if (typeof document !== 'undefined') {
            let found = false;
            for (let attempt = 0; attempt < 100; attempt += 1) {
                if (document.querySelector(selector)) {
                    found = true;
                    break;
                }
                await new Promise((resolve) => { setTimeout(resolve, 10); });
            }
            if (!found) return makeFailure('RESULT_UNAVAILABLE');
        }

        return {
            ok: true,
            jobId: call.jobId,
            selector,
            bytes: confirmed.bytes,
            mime: 'video/mp4',
        };
    }

    async function dispatch(name: ToolName | string, raw: unknown): Promise<Record<string, unknown>> {
        const parsed = parseCall(name, raw);
        if (!parsed.ok) return { ...parsed };
        try {
            switch (parsed.name) {
                case 'inspect_project':
                    return { ...(await inspectProject(parsed)) };
                case 'list_overlay_templates':
                    return listTemplates();
                case 'open_preview':
                    return { ...(await openPreview(parsed)) };
                case 'configure_preview':
                    return { ...configurePreview(parsed) };
                case 'start_export':
                    return { ...(await startExport(parsed)) };
                case 'cancel_export':
                    return { ...cancelExport(parsed) };
                case 'prepare_download':
                    return { ...(await prepareDownload(parsed)) };
                default:
                    return { ...makeFailure('INVALID_INPUT') };
            }
        } catch {
            // Never surface exception detail (may contain file/track data).
            return { ...makeFailure('INTERNAL') };
        }
    }

    return {
        dispatch,
        preflight,
        revision: () => revision,
        dispose: () => {
            stopWatching();
            stopPreviewWatching();
        },
    };
}
