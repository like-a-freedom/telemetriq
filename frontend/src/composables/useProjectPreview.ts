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

    watch(
        () => [filesStore.videoFile, filesStore.gpxData, settingsStore.runnerWeightKg] as const,
        () => {
            timeline.value = null;
            isReady.value = false;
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

        isOpening.value = true;
        try {
            const points = preparePointsWithPower(
                filesStore.gpxData.points,
                settingsStore.runnerWeightKg,
            );
            timeline.value = buildTelemetryTimeline(points);
            prepared = {
                videoFile: filesStore.videoFile,
                gpxData: filesStore.gpxData,
                weightKg: settingsStore.runnerWeightKg,
            };
            await syncStore.performAutoSync(
                filesStore.gpxData.points,
                filesStore.videoMeta?.startTime,
                filesStore.videoMeta?.gps?.lat,
                filesStore.videoMeta?.gps?.lon,
            );
            isReady.value = true;
        } finally {
            isOpening.value = false;
        }
    }

    const trackSeconds = computed(() =>
        filesStore.gpxData ? trackSpanSeconds(filesStore.gpxData.points) : 0,
    );

    function inspectPreview(): PreviewSnapshot {
        const config = settingsStore.overlayConfig;
        const frames = timeline.value ?? [];
        const present = presentMetrics(frames);
        const enabled = enabledMetrics(config);
        const points = filesStore.gpxData?.points ?? [];

        const overlay = isNamedTemplateId(config.templateId)
            ? {
                templateId: config.templateId,
                metrics: enabled,
                ...(templateSupportsPosition(config.templateId)
                    ? { position: config.position }
                    : {}),
            }
            : null;

        const powerSource: PreviewSnapshot['powerSource'] = hasNativePowerData(points)
            ? 'recorded'
            : frames.some(
                (frame) => typeof frame.powerWatts === 'number' && Number.isFinite(frame.powerWatts),
            )
                ? 'estimated'
                : 'absent';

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
            powerSource,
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
