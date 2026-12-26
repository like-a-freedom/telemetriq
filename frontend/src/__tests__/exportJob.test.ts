import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import type { ExportSnapshot } from '../modules/exportJob';

interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

const h = vi.hoisted(() => {
    interface ProcInstance {
        options: Record<string, unknown> & {
            onProgress?: (p: Record<string, unknown>) => void;
        };
        deferred: Deferred<Blob> | null;
        cancelCalls: number;
        pauseCalls: number;
        resumeCalls: number;
        processCalls: number;
    }
    const instances: ProcInstance[] = [];
    const state = {
        instances,
        cancelRejects: true,
        wakeDeferred: null as Deferred<void> | null,
        wakeRequestCalls: 0,
        wakeReleaseCalls: 0,
        navigationBlocked: false,
        routerPushCalls: [] as string[],
    };
    return state;
});

vi.mock('../modules/videoProcessor', () => ({
    VideoProcessor: class MockVideoProcessor {
        options: Record<string, unknown>;
        deferred: Deferred<Blob>;
        cancelCalls = 0;
        pauseCalls = 0;
        resumeCalls = 0;
        processCalls = 0;
        constructor(options: Record<string, unknown>) {
            this.options = options;
            this.deferred = deferred<Blob>();
            h.instances.push(this as never);
        }
        process(): Promise<Blob> {
            this.processCalls += 1;
            return this.deferred.promise;
        }
        cancel(): void {
            this.cancelCalls += 1;
            if (h.cancelRejects) this.deferred.reject(new Error('cancelled'));
        }
        pause(): void {
            this.pauseCalls += 1;
        }
        resume(): void {
            this.resumeCalls += 1;
        }
    },
}));

vi.mock('../modules/videoProcessing/workerRunner', () => ({
    canUseVideoProcessingWorker: () => false,
    WorkerVideoProcessor: class {
        constructor() {
            throw new Error('worker should not be used in tests');
        }
    },
}));

vi.mock('../router', () => ({
    default: {
        push: (path: string) => {
            h.routerPushCalls.push(path);
            return Promise.resolve(h.navigationBlocked ? new Error('aborted') : undefined);
        },
        currentRoute: { get value() { return { name: h.navigationBlocked ? 'preview' : 'processing' }; } },
    },
}));

vi.mock('../composables/useWakeLock', () => ({
    useWakeLock: () => ({
        isSupported: true,
        isActive: { value: false },
        request: () => {
            h.wakeRequestCalls += 1;
            return h.wakeDeferred ? h.wakeDeferred.promise : Promise.resolve();
        },
        release: () => {
            h.wakeReleaseCalls += 1;
            return Promise.resolve();
        },
        ensureVisibilityListener: () => {},
    }),
}));

import { useExportJob } from '../composables/useExportJob';
import { useFilesStore } from '../stores/filesStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useSyncStore } from '../stores/syncStore';
import { useProcessingStore } from '../stores/processingStore';

function seedStores() {
    const files = useFilesStore();
    files.videoFile = new File(['x'], 'video.mp4');
    files.videoMeta = {
        duration: 60,
        width: 640,
        height: 360,
        fps: 30,
        codec: 'avc1',
        fileSize: 1000,
        fileName: 'video.mp4',
    } as never;
    files.gpxFile = new File(['<gpx/>'], 'track.gpx');
    files.gpxData = {
        name: 'T',
        points: [
            { lat: 0, lon: 0, time: new Date(0) },
            { lat: 0.001, lon: 0, time: new Date(60_000) },
        ],
        metadata: {},
    };
    useSyncStore().setManualOffset(3);
    return files;
}

function snapshotVia(builder: ReturnType<typeof useExportJob>): ExportSnapshot {
    const snapshot = builder.snapshotFromCurrentStores();
    if (!snapshot) throw new Error('no snapshot');
    return snapshot;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

async function flush(times = 4) {
    for (let i = 0; i < times; i += 1) await tick();
}

describe('useExportJob single owner', () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        h.instances.length = 0;
        h.navigationBlocked = false;
        h.routerPushCalls.length = 0;
        h.cancelRejects = true;
        h.wakeDeferred = null;
        h.wakeRequestCalls = 0;
        h.wakeReleaseCalls = 0;
        Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    });

    it('reserves synchronously, replays same request, rejects changed arguments', async () => {
        seedStores();
        const jobs = useExportJob();
        const snapshot = snapshotVia(jobs);
        const input = { requestId: 'run-1', allowPartial: false, allowSyncWarning: false, allowMissing: false };

        const receipt = jobs.start(snapshot, input);
        expect(receipt).toMatchObject({ ok: true, phase: 'starting' });
        const jobId = receipt.ok ? receipt.jobId : '';

        const replay = jobs.start(snapshot, input);
        expect(replay).toMatchObject({ ok: true, jobId });

        const conflict = jobs.start(snapshot, { ...input, allowPartial: true });
        expect(conflict).toMatchObject({ ok: false, code: 'REQUEST_CONFLICT' });

        await flush();
        expect(h.instances).toHaveLength(1);
        expect(h.routerPushCalls).toContain('/processing');
    });

    it('rejects UI and second agent starts while a job is active', async () => {
        seedStores();
        const jobs = useExportJob();
        jobs.start(snapshotVia(jobs), {
            requestId: 'run-1', allowPartial: false, allowSyncWarning: false, allowMissing: false,
        });
        await flush();

        const uiStart = jobs.startFromCurrentStores();
        expect(uiStart).toMatchObject({ ok: false, code: 'BUSY' });

        const second = jobs.start(snapshotVia(jobs), {
            requestId: 'run-2', allowPartial: false, allowSyncWarning: false, allowMissing: false,
        });
        expect(second).toMatchObject({ ok: false, code: 'BUSY' });
        expect(h.instances).toHaveLength(1);
    });

    it('completes with a nonempty blob and supersedes the previous job on a new start', async () => {
        seedStores();
        const jobs = useExportJob();
        const first = jobs.start(snapshotVia(jobs), {
            requestId: 'run-1', allowPartial: false, allowSyncWarning: false, allowMissing: false,
        });
        await flush();
        const blob = new Blob(['rendered'], { type: 'video/mp4' });
        h.instances[0]!.deferred!.resolve(blob);
        await flush();

        const firstJobId = first.ok ? first.jobId : '';
        expect(jobs.inspect(firstJobId)).toMatchObject({
            ok: true, phase: 'ready', bytes: blob.size, mime: 'video/mp4',
        });
        expect(useProcessingStore().hasResult).toBe(true);

        jobs.start(snapshotVia(jobs), {
            requestId: 'run-2', allowPartial: false, allowSyncWarning: false, allowMissing: false,
        });
        expect(jobs.inspect(firstJobId)).toMatchObject({ ok: false, code: 'JOB_EXPIRED' });
        expect(
            jobs.lookupReplay('run-1', JSON.stringify([false, false, false])),
        ).toMatchObject({ ok: false, code: 'JOB_EXPIRED' });
    });

    it('fails a real-mode empty blob instead of reporting ready', async () => {
        seedStores();
        const jobs = useExportJob();
        const receipt = jobs.start(snapshotVia(jobs), {
            requestId: 'run-1', allowPartial: false, allowSyncWarning: false, allowMissing: false,
        });
        await flush();
        h.instances[0]!.deferred!.resolve(new Blob([], { type: 'video/mp4' }));
        await flush();

        const jobId = receipt.ok ? receipt.jobId : '';
        expect(jobs.inspect(jobId)).toMatchObject({ ok: true, phase: 'failed', code: 'PROCESSING_FAILED' });
        expect(useProcessingStore().hasResult).toBe(false);
    });

    it('does not strand the job when the browser never grants a screen lock', async () => {
        vi.useFakeTimers();
        try {
            seedStores();
            h.wakeDeferred = deferred<void>();
            const jobs = useExportJob();
            jobs.startFromCurrentStores();
            await vi.advanceTimersByTimeAsync(2000);
            expect(h.instances).toHaveLength(1);
            jobs.cancelCurrent();
            await vi.advanceTimersByTimeAsync(1);
            expect(jobs.currentPhase).toBe('cancelled');
        } finally {
            vi.useRealTimers();
        }
    });

    it('freezes sampled coordinates and dates before async startup', () => {
        const files = seedStores();
        files.videoMeta!.startTime = new Date(5000);
        const snapshot = snapshotVia(useExportJob());
        const first = files.gpxData!.points[0]!;
        first.lat = 99;
        first.time.setTime(3000);
        files.videoMeta!.startTime.setTime(7000);
        expect(snapshot.gpxPoints[0]).toMatchObject({ lat: 0, time: new Date(0) });
        expect(snapshot.videoMeta.startTime).toEqual(new Date(5000));
    });

    it('cancels during wake-lock acquisition without launching a processor', async () => {
        seedStores();
        h.wakeDeferred = deferred<void>();
        const jobs = useExportJob();
        const receipt = jobs.start(snapshotVia(jobs), {
            requestId: 'run-1', allowPartial: false, allowSyncWarning: false, allowMissing: false,
        });
        const jobId = receipt.ok ? receipt.jobId : '';
        await flush(2);

        const cancelling = jobs.cancel(jobId);
        expect(cancelling).toMatchObject({ ok: true, jobId, phase: 'cancelling' });

        h.wakeDeferred.resolve();
        h.wakeDeferred = null;
        await flush();

        expect(h.instances).toHaveLength(0);
        expect(jobs.inspect(jobId)).toMatchObject({ ok: true, phase: 'cancelled' });
        expect(h.wakeReleaseCalls).toBeGreaterThan(0);
    });

    it('fences late rejection, stale progress, and late resolution after cancel', async () => {
        seedStores();
        h.cancelRejects = false;
        const jobs = useExportJob();
        const receipt = jobs.start(snapshotVia(jobs), {
            requestId: 'run-1', allowPartial: false, allowSyncWarning: false, allowMissing: false,
        });
        const jobId = receipt.ok ? receipt.jobId : '';
        await flush();

        const onProgress = h.instances[0]!.options.onProgress!;
        onProgress({ phase: 'processing', percent: 40, framesProcessed: 4, totalFrames: 10 });

        jobs.cancel(jobId);
        const progressAfterCancel = { ...useProcessingStore().progress };

        onProgress({ phase: 'processing', percent: 90, framesProcessed: 9, totalFrames: 10 });
        expect(useProcessingStore().progress).toMatchObject(progressAfterCancel);

        h.instances[0]!.deferred!.resolve(new Blob(['late'], { type: 'video/mp4' }));
        await flush();

        expect(jobs.inspect(jobId)).toMatchObject({ ok: true, phase: 'cancelled' });
        expect(useProcessingStore().hasResult).toBe(false);
        expect(useProcessingStore().processingError).toBeNull();
    });

    it('reports the same overall progress as the UI across phase changes', async () => {
        seedStores();
        const jobs = useExportJob();
        jobs.startFromCurrentStores();
        await flush();
        const report = h.instances[0]!.options.onProgress!;
        for (const [phase, percent] of [['processing', 90], ['muxing', 1]] as const) {
            report({ phase, percent, framesProcessed: 9, totalFrames: 10 });
            expect(jobs.inspect()).toMatchObject({
                percent: useProcessingStore().progress.percent, processingPhase: phase,
            });
        }
        jobs.cancelCurrent();
    });

    it('pauses on visibility hidden and cancels from paused', async () => {
        seedStores();
        const jobs = useExportJob();
        const receipt = jobs.start(snapshotVia(jobs), {
            requestId: 'run-1', allowPartial: false, allowSyncWarning: false, allowMissing: false,
        });
        const jobId = receipt.ok ? receipt.jobId : '';
        await flush();

        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        expect(jobs.inspect(jobId)).toMatchObject({ ok: true, phase: 'paused' });
        expect(h.instances[0]!.pauseCalls).toBeGreaterThan(0);

        const cancelling = jobs.cancel(jobId);
        expect(cancelling).toMatchObject({ phase: 'cancelling' });
        await flush();
        expect(jobs.inspect(jobId)).toMatchObject({ ok: true, phase: 'cancelled' });
        expect(h.instances[0]!.cancelCalls).toBeGreaterThan(0);
    });

    it('reports unknown and wrong jobs', () => {
        const jobs = useExportJob();
        expect(jobs.inspect('nope')).toMatchObject({ ok: false, code: 'JOB_NOT_FOUND' });
        expect(jobs.cancel('nope')).toMatchObject({ ok: false, code: 'JOB_NOT_FOUND' });
        expect(jobs.inspect()).toMatchObject({ ok: false, code: 'JOB_NOT_FOUND' });
    });

    it('invalidates ownership when inputs are replaced', async () => {
        const files = seedStores();
        const jobs = useExportJob();
        const receipt = jobs.start(snapshotVia(jobs), {
            requestId: 'run-1', allowPartial: false, allowSyncWarning: false, allowMissing: false,
        });
        const jobId = receipt.ok ? receipt.jobId : '';
        await flush();
        h.instances[0]!.deferred!.resolve(new Blob(['done'], { type: 'video/mp4' }));
        await flush();
        expect(jobs.inspect(jobId)).toMatchObject({ phase: 'ready' });

        files.gpxFile = new File(['<gpx/>'], 'other.gpx');
        expect(jobs.currentJobId()).toBeNull();
        expect(jobs.inspect(jobId)).toMatchObject({ ok: false, code: 'JOB_EXPIRED' });
    });

    it('expires the media but keeps request keys for the lifetime of the tab', async () => {
        const files = seedStores();
        const jobs = useExportJob();
        const input = { requestId: 'original', allowPartial: false, allowSyncWarning: false, allowMissing: false };
        jobs.start(snapshotVia(jobs), input);
        await flush();
        files.gpxFile = new File(['replacement'], 'new.gpx');
        await flush();

        expect(jobs.lookupReplay(input.requestId, '[false,false,false]')).toMatchObject({ code: 'JOB_EXPIRED' });
        expect(jobs.start(snapshotVia(jobs), input)).toMatchObject({ code: 'JOB_EXPIRED' });
        expect(jobs.start(snapshotVia(jobs), { ...input, allowMissing: true })).toMatchObject({ code: 'REQUEST_CONFLICT' });
        expect(jobs.currentJobId()).toBeNull();
    });

    it('stops processing immediately on input replacement and ignores late callbacks', async () => {
        const files = seedStores();
        const jobs = useExportJob();
        jobs.startFromCurrentStores();
        await flush();
        const processing = useProcessingStore();
        expect(processing.isProcessing).toBe(true);
        files.removeVideo();
        expect(processing.isProcessing).toBe(false);
        await flush();
        expect(processing.processingError).toBeNull();
        expect(processing.hasResult).toBe(false);
    });

    it('expires a prepared link when the underlying result is reset', async () => {
        seedStores();
        const jobs = useExportJob();
        jobs.startFromCurrentStores();
        await flush();
        h.instances[0]!.deferred!.resolve(new Blob(['mp4']));
        await flush();
        const id = jobs.currentJobId()!;
        expect(jobs.prepareDownloadUrl(id)).toHaveProperty('url');
        useProcessingStore().reset();
        expect(jobs.agentDownloadUrl).toBeNull();
        expect(jobs.prepareDownloadUrl(id)).toMatchObject({ code: 'JOB_EXPIRED' });
    });

    it('returns to the same preview on agent failure and retains the failed receipt', async () => {
        seedStores();
        const jobs = useExportJob();
        jobs.start(snapshotVia(jobs), { requestId: 'fail', allowPartial: false, allowMissing: false, allowSyncWarning: false });
        await flush();
        h.instances[0]!.deferred!.reject(new Error('decode failed'));
        await flush();
        expect(h.routerPushCalls.at(-1)).toBe('/preview');
        expect(useSyncStore().offsetSeconds).toBe(3);
        expect(jobs.inspect()).toMatchObject({ phase: 'failed', code: 'PROCESSING_FAILED' });
    });

    it('never launches an invisible processor after a navigation guard aborts', async () => {
        seedStores();
        h.navigationBlocked = true;
        const jobs = useExportJob();
        jobs.startFromCurrentStores();
        await flush();
        expect(h.instances).toHaveLength(0);
        expect(jobs.inspect()).toMatchObject({ phase: 'failed' });
    });

    it('waits for stale finalization cleanup before starting another processor', async () => {
        const files = seedStores();
        const jobs = useExportJob();
        const write = deferred<void>();
        vi.spyOn(useProcessingStore(), 'finalizeResult').mockReturnValueOnce(write.promise);
        jobs.startFromCurrentStores();
        await flush();
        h.instances[0]!.deferred!.resolve(new Blob(['first']));
        await flush();
        expect(jobs.currentPhase).toBe('finalizing');
        files.gpxFile = new File(['new'], 'new.gpx');
        jobs.startFromCurrentStores();
        await flush();
        expect(h.instances).toHaveLength(1);
        write.resolve();
        await flush();
        expect(h.instances).toHaveLength(2);
    });

    it('does not bypass storage cleanup on a processing view mount', async () => {
        seedStores();
        const jobs = useExportJob();
        const cleanup = deferred<void>();
        vi.spyOn(useProcessingStore(), 'clearPersistedResult').mockReturnValueOnce(cleanup.promise);
        jobs.startFromCurrentStores();
        jobs.ensureRunning();
        await flush();
        expect(h.instances).toHaveLength(0);
        cleanup.resolve();
        await flush();
        expect(h.instances).toHaveLength(1);
    });

    it('captures an immutable snapshot unaffected by later store edits', async () => {
        seedStores();
        const jobs = useExportJob();
        const snapshot = snapshotVia(jobs);
        useSettingsStore().selectTemplate('minimal-ring');
        useSyncStore().setManualOffset(99);

        jobs.start(snapshot, {
            requestId: 'run-1', allowPartial: false, allowSyncWarning: false, allowMissing: false,
        });
        await flush();

        const options = h.instances[0]!.options;
        expect(options.syncOffsetSeconds).toBe(3);
              expect((options.overlayConfig as { templateId: string }).templateId).toBe(
            snapshot.overlayConfig.templateId,
        );
        expect((options.overlayConfig as { templateId: string }).templateId).not.toBe('minimal-ring');
    });

    it('finalizeResult guard prevents publishing cancelled work', async () => {
        const processing = useProcessingStore();
        await processing.finalizeResult(new Blob(['x'], { type: 'video/mp4' }), () => false);
        expect(processing.hasResult).toBe(false);
    });
});
