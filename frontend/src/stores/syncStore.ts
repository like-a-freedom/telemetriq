import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import type { SyncConfig, TrackPoint } from '../core/types';
import {
    autoSync,
} from '../modules/syncEngine';
import { formatErrorMessage, safeNumber } from './storeUtils';

const DEFAULT_SYNC_CONFIG: SyncConfig = {
    offsetSeconds: 0,
    autoSynced: false,
};

export const useSyncStore = defineStore('sync', () => {
    // State
    const syncConfig = ref<SyncConfig>({ ...DEFAULT_SYNC_CONFIG });
    const autoSyncOffsetSeconds = ref(0);
    const isAutoSyncing = ref(false);
    const syncError = ref<string | null>(null);
    const syncWarning = ref<string | null>(null);
    const manualOverrideActiveRef = ref(false);

    // Computed
    const offsetSeconds = computed(() => syncConfig.value.offsetSeconds);
    const isAutoSynced = computed(() => syncConfig.value.autoSynced);
    /** Read-only view of the internal manual-override flag for shared operations. */
    const manualOverrideActive = computed(() => manualOverrideActiveRef.value);

    // Actions
    function setManualOffset(seconds: number, _videoDurationSeconds?: number): void {
        const safeSeconds = safeNumber(seconds, 0);
        syncConfig.value = {
            offsetSeconds: safeSeconds,
            autoSynced: false,
        };
        manualOverrideActiveRef.value = true;
        syncError.value = null;
    }

    async function performAutoSync(
        gpxPoints: TrackPoint[],
        videoStartTime?: Date,
        videoStartLat?: number,
        videoStartLon?: number,
        allowOverrideManual = false,
    ): Promise<void> {
        if (manualOverrideActiveRef.value && !allowOverrideManual) {
            return;
        }

        isAutoSyncing.value = true;

        try {
            const result = autoSync(
                gpxPoints,
                videoStartTime,
                videoStartLat,
                videoStartLon,
            );

            syncConfig.value = result;
            autoSyncOffsetSeconds.value = result.offsetSeconds;
            manualOverrideActiveRef.value = false;

            // Publish only the final diagnostic. Clearing and reapplying a
            // warning would invalidate an unchanged project revision.
            syncWarning.value = result.warning ?? null;
            syncError.value = result.autoSynced ? null : 'Auto-sync failed. Use manual adjustment.';
        } catch (err) {
            manualOverrideActiveRef.value = false;
            syncWarning.value = null;
            syncError.value = formatErrorMessage(err);
            syncConfig.value = { ...DEFAULT_SYNC_CONFIG };
            autoSyncOffsetSeconds.value = 0;
        } finally {
            isAutoSyncing.value = false;
        }
    }

    function reset(): void {
        syncConfig.value = { ...DEFAULT_SYNC_CONFIG };
        autoSyncOffsetSeconds.value = 0;
        isAutoSyncing.value = false;
        syncError.value = null;
        syncWarning.value = null;
        manualOverrideActiveRef.value = false;
    }

    return {
        syncConfig,
        autoSyncOffsetSeconds,
        isAutoSyncing,
        syncError,
        syncWarning,
        offsetSeconds,
        isAutoSynced,
        manualOverrideActive,
        setManualOffset,
        performAutoSync,
        reset,
    };
});
