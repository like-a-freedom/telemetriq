import { defineStore, type Pinia } from 'pinia';
import { ref, shallowRef, watch } from 'vue';
import router from '../router';
import { buildTelemetryTimeline } from '../modules/telemetryCore';
import { VideoProcessor } from '../modules/videoProcessor';
import { isSimulatedProcessing } from '../modules/processingSimulation';
import {
    WorkerVideoProcessor,
    canUseVideoProcessingWorker,
    type VideoProcessingRunner,
} from '../modules/videoProcessing/workerRunner';
import { makeFailure } from '../modules/projectErrors';
import type { ToolFailure } from '../modules/projectErrors';
import {
    captureExportSnapshot,
    flagsKey,
} from '../modules/exportJob';
import type {
    ExportSnapshot,
    JobInspection,
    JobPhase,
    JobReceipt,
    NormalizedStartInput,
} from '../modules/exportJob';
import { useFilesStore } from '../stores/filesStore';
import { useProcessingStore } from '../stores/processingStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useSyncStore } from '../stores/syncStore';
import { normalizeProcessingError } from '../stores/storeUtils';
import { useWakeLock } from './useWakeLock';

interface JobRecord {
    jobId: string;
    requestId: string;
    snapshot: ExportSnapshot;
    source: 'agent' | 'ui';
    phase: JobPhase;
    percent: number;
    warningCodes: string[];
    resultBlob: Blob | null;
    processor: VideoProcessingRunner | null;
    launched: boolean;
    cancelled: boolean;
    /** Captured at acceptance: navigating to /processing strips `?e2e`. */
    simulated: boolean;
}

const ACTIVE_PHASES: JobPhase[] = [
    'starting',
    'processing',
    'paused',
    'finalizing',
    'cancelling',
];

const TERMINAL_PHASES: JobPhase[] = ['ready', 'failed', 'cancelled'];

function newJobId(): string {
    return globalThis.crypto?.randomUUID?.()
        ?? `job-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
}

/**
 * One export owner per tab (R6–R7). UI and agent starts reserve a job
 * synchronously, then run a single fenced processor lifecycle. All late
 * callbacks are guarded by job identity and cancellation state.
 */
export const useExportJobStore = defineStore('exportJob', () => {
    const filesStore = useFilesStore();
    const settingsStore = useSettingsStore();
    const syncStore = useSyncStore();
    const processingStore = useProcessingStore();
    const wakeLock = useWakeLock();

    const current = shallowRef<JobRecord | null>(null);
    const currentPhase = ref<JobPhase | null>(null);
    const agentDownloadUrl = ref<string | null>(null);
    const agentDownloadJobId = ref<string | null>(null);
    let agentUrlOwned = false;

    function revokeAgentDownloadUrl(): void {
        if (agentDownloadUrl.value && agentUrlOwned) {
            URL.revokeObjectURL(agentDownloadUrl.value);
        }
        agentDownloadUrl.value = null;
        agentDownloadJobId.value = null;
        agentUrlOwned = false;
    }

    // Retain only request metadata for expired jobs, never their media.
    const expired = new Set<string>();
    const ledger = new Map<string, { flags: string; jobId: string }>();
    let storageIdle = Promise.resolve();

    function serializeStorage(operation: () => Promise<void>): Promise<void> {
        const pending = storageIdle.then(operation);
        storageIdle = pending.catch(() => {});
        return pending;
    }

    const isActivePhase = (phase: JobPhase): boolean => ACTIVE_PHASES.includes(phase);

    function syncPhase(record: JobRecord): void {
        if (current.value === record) {
            currentPhase.value = record.phase;
        }
    }

    function isLive(record: JobRecord): boolean {
        return current.value === record && !record.cancelled;
    }

    function inspection(record: JobRecord): JobInspection {
        const base: JobInspection = {
            ok: true,
            phase: record.phase,
            jobId: record.jobId,
            requestId: record.requestId,
            percent: record.phase === 'ready' ? 100 : record.percent,
            warningCodes: [...record.warningCodes],
        };
        if (record.phase === 'processing' || record.phase === 'paused' || record.phase === 'finalizing') {
            base.processingPhase = processingStore.progress.phase;
        }
        if (record.phase === 'ready' && record.resultBlob) {
            base.bytes = record.resultBlob.size;
            base.mime = record.resultBlob.type || 'video/mp4';
        }
        if (record.phase === 'failed') {
            base.code = 'PROCESSING_FAILED';
            base.next = 'USE_UI';
        }
        return base;
    }

    function lookupRecordFailure(jobId: string): ToolFailure | JobRecord {
        const record = current.value;
        if (record?.jobId !== jobId) {
            return makeFailure(expired.has(jobId) ? 'JOB_EXPIRED' : 'JOB_NOT_FOUND');
        }
        return record;
    }

    function inspect(jobId?: string): JobInspection | ToolFailure {
        if (jobId !== undefined) {
            const found = lookupRecordFailure(jobId);
            return 'ok' in found && found.ok === false ? found : inspection(found as JobRecord);
        }
        const record = current.value;
        if (!record) return makeFailure('JOB_NOT_FOUND');
        return inspection(record);
    }

    function lookupReplay(
        requestId: string,
        flags: string,
    ): { jobId: string } | ToolFailure | null {
        const entry = ledger.get(requestId);
        if (!entry) return null;
        if (entry.flags !== flags) return makeFailure('REQUEST_CONFLICT');
        if (current.value?.jobId !== entry.jobId) return makeFailure('JOB_EXPIRED');
        return { jobId: entry.jobId };
    }

    function settleCancelled(record: JobRecord): void {
        if (record.phase === 'cancelling') {
            record.phase = 'cancelled';
            syncPhase(record);
        }
    }

    function onVisibilityChange(record: JobRecord): void {
        if (!isLive(record) || !record.launched) return;
        if (record.phase !== 'processing' && record.phase !== 'paused') return;
        if (document.hidden) {
            record.processor?.pause();
            record.phase = 'paused';
        } else {
            record.processor?.resume();
            record.phase = 'processing';
        }
        syncPhase(record);
    }

    function removeVisibilityListener(record: JobRecord): void {
        document.removeEventListener('visibilitychange', recordVisibilityHandlers.get(record) as EventListener);
        recordVisibilityHandlers.delete(record);
    }

    const recordVisibilityHandlers = new Map<JobRecord, (event: Event) => void>();

    function addVisibilityListener(record: JobRecord): void {
        const handler = () => onVisibilityChange(record);
        recordVisibilityHandlers.set(record, handler);
        document.addEventListener('visibilitychange', handler);
    }

    function createRunner(
        record: JobRecord,
        onProgress: (progress: Parameters<typeof processingStore.updateProgress>[0]) => void,
    ): VideoProcessingRunner {
        const { snapshot } = record;
        const options = {
            videoFile: snapshot.videoFile,
            videoMeta: snapshot.videoMeta,
            telemetryFrames: buildTelemetryTimeline(snapshot.gpxPoints),
            syncOffsetSeconds: snapshot.syncOffsetSeconds,
            overlayConfig: snapshot.overlayConfig,
            onProgress,
        };
        return canUseVideoProcessingWorker()
            ? new WorkerVideoProcessor(options)
            : new VideoProcessor(options);
    }

    async function simulateProcessing(record: JobRecord, totalFrames: number): Promise<void> {
        const steps = 20;
        for (let step = 1; step <= steps; step += 1) {
            if (!isLive(record) || !processingStore.isProcessing) return;
            await new Promise((resolve) => { setTimeout(resolve, 100); });
            if (!isLive(record)) return;
            const framesProcessed = Math.min(
                Math.round((step / steps) * totalFrames),
                totalFrames,
            );
            record.percent = Math.min(99, Math.round((step / steps) * 100));
            processingStore.updateProgress({
                phase: 'processing',
                percent: record.percent,
                framesProcessed,
                totalFrames,
            });
        }
    }

    async function launch(record: JobRecord): Promise<void> {
        if (record.launched) return;
        record.launched = true;
        addVisibilityListener(record);
        wakeLock.ensureVisibilityListener();

        const { snapshot } = record;
        const totalFrames = Math.ceil(snapshot.videoMeta.duration * snapshot.videoMeta.fps);
        processingStore.setLastPersistedVideoFileName(snapshot.videoMeta.fileName);
        processingStore.startProcessing(totalFrames);

        try {
            // A stalled browser permission request must not block encoding.
            let timeout: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    wakeLock.request(),
                    new Promise<void>(resolve => { timeout = setTimeout(resolve, 1000); }),
                ]);
            } finally {
                clearTimeout(timeout);
            }
            if (!isLive(record)) {
                settleCancelled(record);
                return;
            }

            record.phase = 'processing';
            syncPhase(record);

            if (record.simulated) {
                await simulateProcessing(record, totalFrames);
                if (!isLive(record)) return;
                const empty = new Blob([], { type: 'video/mp4' });
                processingStore.setResult(empty);
                record.resultBlob = empty;
                record.percent = 100;
                record.phase = 'ready';
                syncPhase(record);
                return;
            }

            const processor = createRunner(record, (progress) => {
                if (!isLive(record)) return;
                record.percent = progress.percent;
                if (progress.warning && !record.warningCodes.includes('PROCESSING_WARNING')) {
                    record.warningCodes.push('PROCESSING_WARNING');
                }
                processingStore.updateProgress(progress);
            });
            record.processor = processor;

            const blob = await processor.process();
            if (!isLive(record)) return;

            if (!blob || blob.size === 0) {
                record.phase = 'failed';
                syncPhase(record);
                processingStore.setError('Processing failed. Please try again.');
                return;
            }

            record.phase = 'finalizing';
            syncPhase(record);
            await serializeStorage(() => processingStore.finalizeResult(blob, () => isLive(record)));
            if (!isLive(record)) return;

            record.resultBlob = blob;
            record.percent = 100;
            record.phase = 'ready';
            syncPhase(record);
        } catch (error) {
            if (!isLive(record)) return;
            record.phase = 'failed';
            syncPhase(record);
            processingStore.setError(normalizeProcessingError(error));
        } finally {
            settleCancelled(record);
            record.processor = null;
            removeVisibilityListener(record);
            if (current.value === record) void wakeLock.release();
        }
    }

    async function runJob(record: JobRecord): Promise<void> {
        try {
            await serializeStorage(async () => {
                await processingStore.clearPersistedResult();
                await processingStore.deletePersistedProcessingState();
            });
            if (!isLive(record)) return;
            await router.push('/processing');
            if (!isLive(record)) return;
            if (router.currentRoute.value.name !== 'processing') {
                throw new Error('Processing route unavailable');
            }
            await launch(record);
        } catch {
            if (isLive(record)) {
                record.phase = 'failed';
                syncPhase(record);
                processingStore.setError('Processing failed. Please try again.');
            }
        } finally {
            settleCancelled(record);
            if (isLive(record) && record.source === 'agent' && record.phase === 'failed'
                && router.currentRoute.value.name === 'processing') {
                await router.push('/preview').catch(() => {});
            }
        }
    }

    function accept(
        snapshot: ExportSnapshot,
        requestId: string,
        flags: string,
        source: 'agent' | 'ui',
    ): JobReceipt | ToolFailure {
        const replay = lookupReplay(requestId, flags);
        if (replay) {
            if ('ok' in replay) return replay;
            return { ok: true, jobId: replay.jobId, phase: 'starting' };
        }
        if (hasActiveJob()) return makeFailure('BUSY');

        revokeAgentDownloadUrl();
        if (current.value) expired.add(current.value.jobId);

        const record: JobRecord = {
            jobId: newJobId(),
            requestId,
            snapshot,
            source,
            phase: 'starting',
            percent: 0,
            warningCodes: [],
            resultBlob: null,
            processor: null,
            launched: false,
            cancelled: false,
            simulated: isSimulatedProcessing(),
        };
        ledger.set(requestId, { flags, jobId: record.jobId });
        current.value = record;
        currentPhase.value = 'starting';

        void runJob(record);
        return { ok: true, jobId: record.jobId, phase: 'starting' };
    }

    function start(
        snapshot: ExportSnapshot,
        input: NormalizedStartInput,
    ): JobReceipt | ToolFailure {
        return accept(snapshot, input.requestId, flagsKey(input), 'agent');
    }

    function snapshotFromCurrentStores(): ExportSnapshot | null {
        return captureExportSnapshot(
            filesStore,
            settingsStore,
            Number.isFinite(syncStore.offsetSeconds) ? syncStore.offsetSeconds : 0,
        );
    }

    function startFromCurrentStores(): JobReceipt | ToolFailure {
        const snapshot = snapshotFromCurrentStores();
        if (!snapshot) return makeFailure('NOT_READY');
        const uiInput: NormalizedStartInput = {
            requestId: `ui-${newJobId()}`,
            allowPartial: false,
            allowSyncWarning: false,
            allowMissing: false,
        };
        return accept(snapshot, uiInput.requestId, flagsKey(uiInput), 'ui');
    }

    /** The accepting caller owns startup, including storage cleanup and routing. */
    function ensureRunning(): JobReceipt | ToolFailure | JobInspection {
        return current.value ? inspection(current.value) : startFromCurrentStores();
    }

    function hasActiveJob(): boolean {
        const record = current.value;
        return record !== null && isActivePhase(record.phase);
    }

    function hasCurrentJob(): boolean {
        const record = current.value;
        return record !== null;
    }

    function cancel(jobId: string): JobInspection | ToolFailure {
        const found = lookupRecordFailure(jobId);
        if ('ok' in found && found.ok === false) return found;
        const record = found as JobRecord;

        if (record.phase === 'cancelling' || TERMINAL_PHASES.includes(record.phase)) {
            return inspection(record);
        }

        record.cancelled = true;
        record.phase = 'cancelling';
        syncPhase(record);
        record.processor?.cancel();
        processingStore.cancelProcessing();
        void wakeLock.release();
        return inspection(record);
    }

    function cancelCurrent(): JobInspection | ToolFailure | null {
        const record = current.value;
        if (!record) return null;
        return cancel(record.jobId);
    }

    /** ProcessingView unmount while busy cancels and stays on the destination. */
    function handleRouteExit(): void {
        const record = current.value;
        if (record && isActivePhase(record.phase)) {
            cancel(record.jobId);
        }
    }

    function prepareDownloadUrl(
        jobId: string,
    ): { url: string; bytes: number } | ToolFailure {
        const found = lookupRecordFailure(jobId);
        if ('ok' in found && found.ok === false) return found;
        const record = found as JobRecord;

        if (record.phase === 'failed') return makeFailure('PROCESSING_FAILED');
        if (record.phase !== 'ready') return makeFailure('RESULT_UNAVAILABLE');
        const blob = record.resultBlob;
        if (!blob || blob.size === 0) return makeFailure('RESULT_UNAVAILABLE');

        if (agentDownloadJobId.value === jobId && agentDownloadUrl.value) {
            return { url: agentDownloadUrl.value, bytes: blob.size };
        }

        revokeAgentDownloadUrl();

        let url: string;
        if (processingStore.resultBlob === blob && processingStore.resultUrl) {
            // Reuse the store-owned inline URL; the store revokes it.
            url = processingStore.resultUrl;
            agentUrlOwned = false;
        } else {
            url = URL.createObjectURL(blob);
            agentUrlOwned = true;
        }
        agentDownloadUrl.value = url;
        agentDownloadJobId.value = jobId;
        return { url, bytes: blob.size };
    }

    function invalidate(): void {
        revokeAgentDownloadUrl();
        const record = current.value;
        if (!record) return;
        expired.add(record.jobId);
        current.value = null;
        currentPhase.value = null;
        if (isActivePhase(record.phase)) {
            if (!record.cancelled) record.processor?.cancel();
            removeVisibilityListener(record);
            void wakeLock.release();
            processingStore.cancelProcessing();
        } else if (record.phase === 'ready' && processingStore.resultBlob === record.resultBlob) {
            processingStore.reset();
        }
    }

    watch(
        () => processingStore.resultBlob,
        (blob) => {
            const job = current.value;
            if (job?.phase === 'ready' && job.resultBlob !== blob) invalidate();
        },
        { flush: 'sync' },
    );

    // New inputs invalidate prior ownership immediately.
    watch(
        () => filesStore.videoFile,
        () => invalidate(),
        { flush: 'sync' },
    );
    watch(
        () => filesStore.gpxFile,
        () => invalidate(),
        { flush: 'sync' },
    );

    return {
        currentJobId: () => current.value?.jobId ?? null,
        currentPhase,
        wakeLockActive: wakeLock.isActive,
        agentDownloadUrl,
        agentDownloadJobId,
        prepareDownloadUrl,
        revokeAgentDownloadUrl,
        start,
        startFromCurrentStores,
        snapshotFromCurrentStores,
        ensureRunning,
        inspect,
        cancel,
        cancelCurrent,
        lookupReplay,
        hasActiveJob,
        hasCurrentJob,
        invalidate,
        handleRouteExit,
    };
});

export function useExportJob(pinia?: Pinia) {
    return useExportJobStore(pinia);
}
