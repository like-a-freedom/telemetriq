import type {
    ExtendedOverlayConfig,
    OverlayPosition,
    TelemetryFrame,
    TrackPoint,
} from '../core/types';
import { getTemplateConfig, getTemplateDefinition } from './templates';
import type { MetricType } from './templates';

/** Shared metric order used for enabled/present/missing projections. */
export const METRICS_IN_ORDER: MetricType[] = [
    'hr',
    'pace',
    'distance',
    'time',
    'speed',
    'grade',
    'elevation',
    'cadence',
    'power',
];

export type MetricFlagKey =
    | 'showHr'
    | 'showPace'
    | 'showDistance'
    | 'showTime'
    | 'showSpeed'
    | 'showGrade'
    | 'showElevation'
    | 'showCadence'
    | 'showPower';

export const METRIC_FLAG_BY_TYPE: Record<MetricType, MetricFlagKey> = {
    hr: 'showHr',
    pace: 'showPace',
    distance: 'showDistance',
    time: 'showTime',
    speed: 'showSpeed',
    grade: 'showGrade',
    elevation: 'showElevation',
    cadence: 'showCadence',
    power: 'showPower',
};

export const METRIC_FLAG_KEYS: MetricFlagKey[] = METRICS_IN_ORDER.map(
    (metric) => METRIC_FLAG_BY_TYPE[metric],
);

/** TelemetryFrame field backing each metric, for presence summaries. */
export const FRAME_FIELD_BY_METRIC: Record<MetricType, keyof TelemetryFrame> = {
    hr: 'hr',
    pace: 'paceSecondsPerKm',
    distance: 'distanceKm',
    time: 'movingTimeSeconds',
    speed: 'speedKmh',
    grade: 'gradePercent',
    elevation: 'elevationM',
    cadence: 'cadenceRpm',
    power: 'powerWatts',
};

export const OVERLAY_POSITIONS: OverlayPosition[] = [
    'top-left',
    'top-right',
    'bottom-left',
    'bottom-right',
];

export interface OverlayChoice {
    templateId: string;
    metrics: MetricType[];
    position?: OverlayPosition;
}

export type SyncChoice =
    | { mode: 'auto' }
    | { mode: 'offset'; offsetSeconds: number };

export interface PreviewChange {
    overlay?: OverlayChoice;
    sync?: SyncChoice;
}

export type OverlayValidationCode =
    | 'INVALID_INPUT'
    | 'UNKNOWN_TEMPLATE'
    | 'UNSUPPORTED_METRICS'
    | 'REQUIRED_METRICS'
    | 'UNSUPPORTED_POSITION';

export type OverlayValidation =
    | { ok: true }
    | { ok: false; code: OverlayValidationCode; metrics?: MetricType[] };

export function templateSupportsPosition(templateId: string): boolean {
    return getTemplateDefinition(templateId)?.capabilities.supportsPosition ?? false;
}

export function isNamedTemplateId(templateId: string): boolean {
    return templateId !== 'custom' && getTemplateDefinition(templateId) !== undefined;
}

/**
 * Force template constraints: unsupported metrics off, required metrics on.
 * Single implementation shared by the settings store and agent edits.
 */
export function applyTemplateMetricConstraints(
    config: ExtendedOverlayConfig,
): ExtendedOverlayConfig {
    const capabilities = getTemplateDefinition(config.templateId)?.capabilities;
    if (!capabilities) return config;

    const next = { ...config };
    for (const [metric, flagKey] of Object.entries(METRIC_FLAG_BY_TYPE) as Array<
        [MetricType, MetricFlagKey]
    >) {
        if (!capabilities.supportedMetrics.includes(metric)) {
            next[flagKey] = false;
            continue;
        }
        if (capabilities.requiredMetrics.includes(metric)) {
            next[flagKey] = true;
        }
    }
    return next;
}

export function enabledMetrics(config: ExtendedOverlayConfig): MetricType[] {
    return METRICS_IN_ORDER.filter((metric) => config[METRIC_FLAG_BY_TYPE[metric]]);
}

export function validateOverlayChoice(choice: OverlayChoice): OverlayValidation {
    const definition = getTemplateDefinition(choice.templateId);
    if (!definition || choice.templateId === 'custom') {
        return { ok: false, code: 'UNKNOWN_TEMPLATE' };
    }

    const metrics = choice.metrics;
    if (!Array.isArray(metrics) || metrics.length === 0) {
        return { ok: false, code: 'INVALID_INPUT' };
    }
    const hasDuplicates = new Set(metrics).size !== metrics.length;
    const hasUnknown = metrics.some((metric) => !METRICS_IN_ORDER.includes(metric));
    if (hasDuplicates || hasUnknown) {
        return { ok: false, code: 'INVALID_INPUT' };
    }

    const { supportedMetrics, requiredMetrics, supportsPosition } = definition.capabilities;

    const unsupported = METRICS_IN_ORDER.filter(
        (metric) => metrics.includes(metric) && !supportedMetrics.includes(metric),
    );
    if (unsupported.length > 0) {
        return { ok: false, code: 'UNSUPPORTED_METRICS', metrics: unsupported };
    }

    const missingRequired = requiredMetrics.filter((metric) => !metrics.includes(metric));
    if (missingRequired.length > 0) {
        return { ok: false, code: 'REQUIRED_METRICS', metrics: [...missingRequired] };
    }

    if (choice.position !== undefined) {
        if (!OVERLAY_POSITIONS.includes(choice.position)) {
            return { ok: false, code: 'INVALID_INPUT' };
        }
        if (!supportsPosition) {
            return { ok: false, code: 'UNSUPPORTED_POSITION' };
        }
    }

    return { ok: true };
}

/**
 * Build the next overlay config for a validated choice. Switching templates
 * reuses that template's defaults (preserving a custom position where the
 * target supports it, mirroring the UI selector); the same template keeps
 * unrelated settings. Explicit metrics then replace the enabled set exactly.
 */
export function buildOverlay(
    current: ExtendedOverlayConfig,
    choice: OverlayChoice,
): ExtendedOverlayConfig {
    let base: ExtendedOverlayConfig;

    if (choice.templateId !== current.templateId) {
        base = getTemplateConfig(choice.templateId);
        if (
            current.templateId === 'custom'
            && choice.position === undefined
            && templateSupportsPosition(choice.templateId)
        ) {
            base.position = current.position;
        }
    } else {
        base = { ...current };
    }

    for (const metric of METRICS_IN_ORDER) {
        base[METRIC_FLAG_BY_TYPE[metric]] = choice.metrics.includes(metric);
    }

    if (choice.position !== undefined) {
        base.position = choice.position;
    }

    return applyTemplateMetricConstraints(base);
}

/**
 * Seconds of video covered by the track span at a sync offset.
 * GPX seconds = video seconds + offset.
 */
export function coverageSeconds(videoSeconds: number, trackSeconds: number, offsetSeconds: number): number {
    if (!Number.isFinite(videoSeconds) || !Number.isFinite(trackSeconds) || !Number.isFinite(offsetSeconds)) {
        return 0;
    }
    const start = Math.max(0, -offsetSeconds);
    const end = Math.min(videoSeconds, trackSeconds - offsetSeconds);
    return Math.max(0, end - start);
}

/** Track span in seconds; 0 for unusable (short or out-of-order) tracks. */
export function trackSpanSeconds(points: TrackPoint[]): number {
    if (points.length < 2) return 0;
    for (let i = 1; i < points.length; i++) {
        const time = points[i]!.time.getTime();
        if (!Number.isFinite(time) || time < points[i - 1]!.time.getTime()) return 0;
    }
    const span = (points[points.length - 1]!.time.getTime() - points[0]!.time.getTime()) / 1000;
    return Number.isFinite(span) && span > 0 ? span : 0;
}

/** Metrics with at least one finite sample in the prepared timeline. */
export function presentMetrics(frames: TelemetryFrame[]): MetricType[] {
    return METRICS_IN_ORDER.filter((metric) => {
        const field = FRAME_FIELD_BY_METRIC[metric];
        return frames.some((frame) => {
            const value = frame[field];
            return typeof value === 'number' && Number.isFinite(value);
        });
    });
}

export interface PreviewSnapshot {
    video: { durationSeconds: number; width: number; height: number } | null;
    trackSeconds: number;
    overlay: {
        templateId: string;
        metrics: MetricType[];
        position?: OverlayPosition;
    } | null;
    present: MetricType[];
    powerSource: 'recorded' | 'estimated' | 'absent';
    missing: MetricType[];
    sync: {
        mode: 'auto' | 'manual';
        offsetSeconds: number;
        autoSynced: boolean;
        hasWarning: boolean;
        hasError: boolean;
        coverageSeconds: number;
    };
}

export type PreviewEditResult =
    | { ok: true; changed: boolean; snapshot: PreviewSnapshot }
    | { ok: false; code: OverlayValidationCode | 'NO_OVERLAP'; metrics?: MetricType[] };
