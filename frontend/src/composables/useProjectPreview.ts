import { defineStore, type Pinia } from 'pinia';
import { computed, ref, watch } from 'vue';
import type { GpxData, TelemetryFrame } from '../core/types';
import { buildTelemetryTimeline } from '../modules/telemetryCore';
import { hasNativePowerData, preparePointsWithPower } from '../modules/telemetry/powerEstimator';
import {
    buildOverlay,
    coverageSeconds,
    enabledMetrics,
    isNamedTemplateId,
    presentMetrics,
    templateSupportsPosition,
    trackSpanSeconds,
    validateOverlayChoice,
} from '../modules/previewSettings';
import type {
    PreviewChange,
    PreviewEditResult,
    PreviewSnapshot,
} from '../modules/previewSettings';
import { useFilesStore } from '../stores/filesStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useSyncStore } from '../stores/syncStore';

interface PreparedPair {
    videoFile: File;
    gpxData: GpxData;
    weightKg: number | null;
}

/**
 * One shared preview lifecycle per app: prepares the telemetry timeline and
 * auto-sync exactly once per input pair, then serves inspections and edits
 * to both the Vue preview and WebMCP tools. Inputs or weight changes
 * invalidate the prepared pair synchronously.
 */
export const useProjectPreviewStore = defineStore('projectPreview', () => {
    const filesStore = useFilesStore();
    const settingsStore = useSettingsStore();
    const syncStore = useSyncStore();

    const timeline = ref<TelemetryFrame[] | null>(null);
    const isOpening = ref(false);
    const isReady = ref(false);
    let prepared: PreparedPair | null = null;

    // Alignment belongs to one pair. Rebuilding the power estimate alone
    // must keep the user's manual alignment.
    watch(
        [() => filesStore.videoFile, () => filesStore.gpxFile, () => filesStore.gpxData],
        () => syncStore.reset(),
        { flush: 'sync' },
    );

    watch(
        () => [filesStore.videoFile, filesStore.gpxFile, filesStore.gpxData, settingsStore.runnerWeightKg] as const,
        () => {
            timeline.value = null;
            isReady.value = false;
            isOpening.value = false;
            prepared = null;
        },
        { flush: 'sync' },
    );

    function matchesPreparedPair(): boolean {
        return prepared !== null
            && prepared.videoFile === filesStore.videoFile
            && prepared.gpxData === filesStore.gpxData
            && prepared.weightKg === settingsStore.runnerWeightKg
            && timeline.value !== null;
    }

    async function openPreview(): Promise<void> {
        if (!filesStore.isReady || !filesStore.gpxData || !filesStore.videoFile) return;
        if (matchesPreparedPair()) return;

        const videoFile = filesStore.videoFile;
        const gpxData = filesStore.gpxData;
        const weightKg = settingsStore.runnerWeightKg;
        const isSamePair = (): boolean =>
            filesStore.videoFile === videoFile
            && filesStore.gpxData === gpxData
            && settingsStore.runnerWeightKg === weightKg;

        isOpening.value = true;
        try {
            const points = preparePointsWithPower(
                gpxData.points,
                weightKg,
            );
            timeline.value = buildTelemetryTimeline(points);
            prepared = {
                videoFile,
                gpxData,
                weightKg,
            };
            await syncStore.performAutoSync(
                gpxData.points,
                filesStore.videoMeta?.startTime,
                filesStore.videoMeta?.gps?.lat,
                filesStore.videoMeta?.gps?.lon,
            );
            // Inputs may be replaced while automatic synchronization awaits.
            // Never publish readiness for an outdated pair.
            if (!isSamePair()) return;
            isReady.value = true;
        } finally {
            if (isSamePair()) {
                isOpening.value = false;
            }
        }
    }

    const trackSeconds = computed(() =>
        filesStore.gpxData ? trackSpanSeconds(filesStore.gpxData.points) : 0,
    );

    // Polling and overlay edits reuse the same track summary.
    const metrics = computed(() => presentMetrics(timeline.value ?? []));
    const powerSource = computed<PreviewSnapshot['powerSource']>(() => {
        if (hasNativePowerData(filesStore.gpxData?.points ?? [])) return 'recorded';
        return metrics.value.includes('power') ? 'estimated' : 'absent';
    });

    function inspectPreview(): PreviewSnapshot {
        const config = settingsStore.overlayConfig;
        const present = [...metrics.value];
        const enabled = enabledMetrics(config);
        const overlay = isNamedTemplateId(config.templateId)
            ? {
                templateId: config.templateId,
                metrics: enabled,
                ...(templateSupportsPosition(config.templateId)
                    ? { position: config.position }
                    : {}),
            }
            : null;

        const isManual = syncStore.manualOverrideActive;
        const videoDuration = filesStore.videoMeta?.duration ?? 0;

        return {
            video: filesStore.videoMeta
                ? {
                    durationSeconds: filesStore.videoMeta.duration,
                    width: filesStore.videoMeta.width,
                    height: filesStore.videoMeta.height,
                }
                : null,
            trackSeconds: trackSeconds.value,
            overlay,
            present,
            powerSource: powerSource.value,
            missing: enabled.filter((metric) => !present.includes(metric)),
            sync: {
                mode: isManual ? 'manual' : 'auto',
                offsetSeconds: syncStore.offsetSeconds,
                autoSynced: syncStore.isAutoSynced,
                hasWarning: !isManual && syncStore.syncWarning !== null,
                hasError: syncStore.syncError !== null,
                coverageSeconds: coverageSeconds(
                    videoDuration,
                    trackSeconds.value,
                    syncStore.offsetSeconds,
                ),
            },
        };
    }

    function configurePreview(change: PreviewChange): PreviewEditResult {
        if (!change.overlay && !change.sync) {
            return { ok: false, code: 'INVALID_INPUT' };
        }

        // Validate both groups before committing anything (atomic edits).
        let nextOverlay = settingsStore.overlayConfig;
        if (change.overlay) {
            const validation = validateOverlayChoice(change.overlay);
            if (!validation.ok) {
                return validation.metrics
                    ? { ok: false, code: validation.code, metrics: validation.metrics }
                    : { ok: false, code: validation.code };
            }
            nextOverlay = buildOverlay(settingsStore.overlayConfig, change.overlay);
        }

        if (change.sync?.mode === 'offset') {
            if (!Number.isFinite(change.sync.offsetSeconds)) {
                return { ok: false, code: 'INVALID_INPUT' };
            }
            const coverage = coverageSeconds(
                filesStore.videoMeta?.duration ?? 0,
                trackSeconds.value,
                change.sync.offsetSeconds,
            );
            if (coverage <= 0) {
                return { ok: false, code: 'NO_OVERLAP' };
            }
        }

        const before = JSON.stringify({
            overlay: settingsStore.overlayConfig,
            offset: syncStore.offsetSeconds,
            autoSynced: syncStore.isAutoSynced,
            manual: syncStore.manualOverrideActive,
        });

        // One synchronous turn: overlay and sync move together.
        settingsStore.overlayConfig = nextOverlay;
        if (change.sync?.mode === 'offset') {
            syncStore.setManualOffset(change.sync.offsetSeconds === 0 ? 0 : change.sync.offsetSeconds);
        } else if (change.sync?.mode === 'auto') {
            // Explicit auto intentionally replaces a manual choice. The
            // engine runs synchronously inside performAutoSync.
            void syncStore.performAutoSync(
                filesStore.gpxData?.points ?? [],
                filesStore.videoMeta?.startTime,
                filesStore.videoMeta?.gps?.lat,
                filesStore.videoMeta?.gps?.lon,
                true,
            );
        }

        const after = JSON.stringify({
            overlay: settingsStore.overlayConfig,
            offset: syncStore.offsetSeconds,
            autoSynced: syncStore.isAutoSynced,
            manual: syncStore.manualOverrideActive,
        });

        return { ok: true, changed: before !== after, snapshot: inspectPreview() };
    }

    return {
        timeline,
        isOpening,
        isReady,
        trackSeconds,
        openPreview,
        inspectPreview,
        configurePreview,
    };
});

export function useProjectPreview(pinia?: Pinia) {
    return useProjectPreviewStore(pinia);
}
