import { defineStore } from 'pinia';
import { ref, watch } from 'vue';
import router from '../router';
import { buildTelemetryTimeline } from '../modules/telemetryCore';
import { VideoProcessor } from '../modules/videoProcessor';
import {
    WorkerVideoProcessor,
    canUseVideoProcessingWorker,
    type VideoProcessingRunner,
} from '../modules/videoProcessing/workerRunner';
import { makeFailure } from '../modules/webmcp/contract';
import type { ToolFailure } from '../modules/webmcp/contract';
import {
    captureExportSnapshot,
    flagsKey,
} from '../modules/webmcp/project';
import type {
    ExportSnapshot,
    JobInspection,
    JobPhase,
    JobReceipt,
    NormalizedStartInput,
} from '../modules/webmcp/project';
import { useFilesStore } from '../stores/filesStore';
import { useProcessingStore } from '../stores/processingStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useSyncStore } from '../stores/syncStore';
import { normalizeProcessingError } from '../stores/storeUtils';
import { useWakeLock } from './useWakeLock';

interface JobRecord {
    jobId: string;
    requestId: string;
    flags: string;
    snapshot: ExportSnapshot;
    source: 'agent' | 'ui';
    phase: JobPhase;
    percent: number;
    warningCodes: string[];
    resultBlob: Blob | null;
    processor: VideoProcessingRunner | null;
    launched: boolean;
    cancelled: boolean;
    superseded: boolean;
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

/**
 * Simulated processing exists only for dev E2E fixtures. Production builds
 * always run the real processor even with `?e2e` present, and WebMCP tools
 * are never exposed in simulated mode (enforced at registration).
 */
export function isSimulatedProcessing(): boolean {
    if (!import.meta.env.DEV) return false;
    if (typeof window === 'undefined') return false;
    return new URLSearchParams(window.location.search).has('e2e')
        || window.sessionStorage.getItem('e2e-mode') === '1';
}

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

    const currentId = ref<string | null>(null);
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

    const records = new Map<string, JobRecord>();
    const ledger = new Map<string, { flags: string; jobId: string }>();

    const currentRecord = (): JobRecord | null =>
        currentId.value ? (records.get(currentId.value) ?? null) : null;

    const isActivePhase = (phase: JobPhase): boolean => ACTIVE_PHASES.includes(phase);

    function syncPhase(record: JobRecord): void {
        if (currentRecord() === record) {
            currentPhase.value = record.phase;
        }
    }

    function isLive(record: JobRecord): boolean {
        return currentRecord() === record && !record.cancelled && !record.superseded;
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
        const record = records.get(jobId);
        if (!record) return makeFailure('JOB_NOT_FOUND');
        if (record.superseded) return makeFailure('JOB_EXPIRED');
        return record;
    }

    function inspect(jobId?: string): JobInspection | ToolFailure {
        if (jobId !== undefined) {
            const found = lookupRecordFailure(jobId);
            return 'ok' in found && found.ok === false ? found : inspection(found as JobRecord);
        }
        const record = currentRecord();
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
        const record = records.get(entry.jobId);
        if (!record || record.superseded) return makeFailure('JOB_EXPIRED');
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
            await wakeLock.request();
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
            await processingStore.finalizeResult(blob, () => isLive(record));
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
            await wakeLock.release();
        }
    }

    async function runJob(record: JobRecord): Promise<void> {
        try {
            // Serialize storage cleanup before this job writes anything.
            await processingStore.clearPersistedResult();
            await processingStore.deletePersistedProcessingState();
            if (!isLive(record)) {
                settleCancelled(record);
                return;
            }
            await router.push('/processing');
            if (!isLive(record)) {
                settleCancelled(record);
                return;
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
            if (record.phase === 'cancelling') settleCancelled(record);
            await wakeLock.release();
        }
    }

    function accept(
        snapshot: ExportSnapshot,
        requestId: string,
        flags: string,
        source: 'agent' | 'ui',
    ): JobReceipt | ToolFailure {
        const existing = ledger.get(requestId);
        if (existing) {
            if (existing.flags !== flags) return makeFailure('REQUEST_CONFLICT');
            const existingRecord = records.get(existing.jobId);
            if (!existingRecord || existingRecord.superseded) {
                return makeFailure('JOB_EXPIRED');
            }
            return { ok: true, jobId: existing.jobId, phase: 'starting' };
        }

        const current = currentRecord();
        if (current && isActivePhase(current.phase)) {
            return makeFailure('BUSY');
        }

        revokeAgentDownloadUrl();
        for (const record of records.values()) {
            record.superseded = true;
        }

        const record: JobRecord = {
            jobId: newJobId(),
            requestId,
            flags,
            snapshot,
            source,
            phase: 'starting',
            percent: 0,
            warningCodes: [],
            resultBlob: null,
            processor: null,
            launched: false,
            cancelled: false,
            superseded: false,
            simulated: isSimulatedProcessing(),
        };
        records.set(record.jobId, record);
        ledger.set(requestId, { flags, jobId: record.jobId });
        currentId.value = record.jobId;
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

    /** Mount-time entry: launch the reserved job, or start a legacy UI job. */
    function ensureRunning(): JobReceipt | ToolFailure | JobInspection {
        const record = currentRecord();
        if (record && !record.superseded) {
            if (!record.launched && isActivePhase(record.phase)) {
                void launch(record);
            }
            return inspection(record);
        }
        return startFromCurrentStores();
    }

    function hasActiveJob(): boolean {
        const record = currentRecord();
        return record !== null && !record.superseded && isActivePhase(record.phase);
    }

    function hasCurrentJob(): boolean {
        const record = currentRecord();
        return record !== null && !record.superseded;
    }

    function cancel(jobId: string): JobInspection | ToolFailure {
        const found = lookupRecordFailure(jobId);
        if ('ok' in found && found.ok === false) return found;
        const record = found as JobRecord;

        if (TERMINAL_PHASES.includes(record.phase)) {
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
        const record = currentRecord();
        if (!record) return null;
        return cancel(record.jobId);
    }

    /** ProcessingView unmount while busy cancels and stays on the destination. */
    function handleRouteExit(): void {
        const record = currentRecord();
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
        const record = currentRecord();
        if (record && isActivePhase(record.phase)) {
            record.cancelled = true;
            record.processor?.cancel();
            record.phase = 'cancelled';
            record.processor = null;
            removeVisibilityListener(record);
            void wakeLock.release();
        }
        for (const item of records.values()) {
            item.superseded = true;
        }
        ledger.clear();
        currentId.value = null;
        currentPhase.value = null;
    }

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
        currentJobId: () => currentId.value,
        currentPhase,
        wakeLockActive: wakeLock.isActive,
        agentDownloadUrl,
        agentDownloadJobId,
        prepareDownloadUrl,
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

export function useExportJob() {
    return useExportJobStore();
}
