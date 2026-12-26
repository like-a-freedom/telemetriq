import type { ExtendedOverlayConfig, TrackPoint, VideoMeta } from '../core/types';
import type { useFilesStore } from '../stores/filesStore';
import type { useSettingsStore } from '../stores/settingsStore';
import { preparePointsWithPower } from './telemetry/powerEstimator';

type FilesStore = ReturnType<typeof useFilesStore>;
type SettingsStore = ReturnType<typeof useSettingsStore>;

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
    phase: JobPhase;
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
        gpxPoints: preparedPoints.map(point => Object.freeze({
            ...point,
            time: new Date(point.time),
        })),
        runnerWeightKg: settings.runnerWeightKg,
        videoMeta: {
            ...files.videoMeta,
            ...(files.videoMeta.startTime ? { startTime: new Date(files.videoMeta.startTime) } : {}),
            ...(files.videoMeta.gps ? { gps: { ...files.videoMeta.gps } } : {}),
        },
    };
    Object.freeze(snapshot.overlayConfig);
    Object.freeze(snapshot.gpxPoints);
    Object.freeze(snapshot.videoMeta);
    return Object.freeze(snapshot);
}
