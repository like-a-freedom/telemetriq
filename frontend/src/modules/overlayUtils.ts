import type { ExtendedOverlayConfig, OverlayContext2D } from '../core/types';

export type { OverlayContext2D } from '../core/types';

/**
 * An elapsed-time label is paintable only when it is a plain clock string.
 * Non-finite moving time formats as "NaN:NaN"/"Infinity" and must never reach
 * the video; callers fall back to their own missing-data presentation.
 */
export function isValidElapsedText(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && !/(NaN|Infinity|undefined)/.test(value);
}

export type ResolutionTuning = {
    textScale: number;
    spacingScale: number;
    labelTrackingScale: number;
};

export function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

export function getResolutionTuning(width: number, height: number): ResolutionTuning {
    const shortSide = Math.min(width, height);
    const textScale = clamp(shortSide / 1080, 0.86, 1.18);
    const spacingScale = clamp(shortSide / 1080, 0.92, 1.1);
    const labelTrackingScale = shortSide < 900 ? 0.82 : 1;
    return {
        textScale,
        spacingScale,
        labelTrackingScale,
    };
}

export function fontWeightValue(weight: string): number {
    switch (weight) {
        case 'light': return 300;
        case 'normal': return 400;
        case 'medium': return 500;
        case 'semibold': return 600;
        case 'bold': return 700;
        default: return 400;
    }
}

export function applyTextShadow(ctx: OverlayContext2D, config: ExtendedOverlayConfig): void {
    if (config.textShadow && config.textShadowColor) {
        ctx.shadowColor = config.textShadowColor;
        ctx.shadowBlur = config.textShadowBlur || 4;
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = 0;
    }
}

export function drawTrackedText(
    ctx: OverlayContext2D,
    text: string,
    x: number,
    y: number,
    letterSpacingEm: number,
    fontSize: number,
): void {
    const spacing = fontSize * letterSpacingEm;
    let curX = x;
    for (const char of text) {
        ctx.fillText(char, curX, y);
        curX += ctx.measureText(char).width + spacing;
    }
}

export function measureTrackedTextWidth(
    ctx: OverlayContext2D,
    text: string,
    letterSpacingEm: number,
    fontSize: number,
): number {
    if (!text) return 0;
    const spacing = fontSize * letterSpacingEm;
    let width = 0;
    for (let i = 0; i < text.length; i++) {
        width += ctx.measureText(text[i]!).width;
        if (i < text.length - 1) width += spacing;
    }
    return width;
}

export function getMarginLabel(label: string): string {
    switch (label.toLowerCase()) {
        case 'heart rate': return 'HR';
        case 'distance': return 'DIST';
        default:
            return label.toUpperCase();
    }
}

export const OVERLAY_GRADIENT_STEPS = 12;
export const OVERLAY_SCRIM_EASE_END_STOP = 0.75;

type RgbaTuple = [number, number, number, number];

function parseRgbaColor(color: string): RgbaTuple | null {
    const trimmed = color.trim().toLowerCase();
    if (trimmed === 'transparent') return [0, 0, 0, 0];

    const hex = trimmed.match(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/);
    if (hex) {
        const value = hex[1]!;
        if (value.length === 3 || value.length === 4) {
            const r = Number.parseInt(value[0]! + value[0]!, 16);
            const g = Number.parseInt(value[1]! + value[1]!, 16);
            const b = Number.parseInt(value[2]! + value[2]!, 16);
            const a = value.length === 4 ? Number.parseInt(value[3]! + value[3]!, 16) / 255 : 1;
            return [r, g, b, a];
        }
        const r = Number.parseInt(value.slice(0, 2), 16);
        const g = Number.parseInt(value.slice(2, 4), 16);
        const b = Number.parseInt(value.slice(4, 6), 16);
        const a = value.length === 8 ? Number.parseInt(value.slice(6, 8), 16) / 255 : 1;
        return [r, g, b, a];
    }

    const rgb = trimmed.match(
        /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9]*\.?[0-9]+))?\s*\)$/,
    );
    if (!rgb) return null;
    return [
        clamp(Number(rgb[1]), 0, 255),
        clamp(Number(rgb[2]), 0, 255),
        clamp(Number(rgb[3]), 0, 255),
        rgb[4] === undefined ? 1 : clamp(Number(rgb[4]), 0, 1),
    ];
}

function smootherstep(t: number): number {
    return t * t * t * (t * (t * 6 - 15) + 10);
}

export interface SmoothGradientOptions {
    /** Stop offset where the ease reaches `endColor` (default `1`; edge scrims use `0.75`). */
    easeEndStop?: number;
    /** Number of intervals along the eased segment (default `12`). */
    steps?: number;
}

/**
 * Populate a CanvasGradient with a C2 smootherstep ramp to eliminate Mach banding
 * and sharp edge seams across all overlay layouts.
 */
export function addSmoothGradientStops(
    gradient: CanvasGradient,
    startColor: string,
    endColor: string,
    options: SmoothGradientOptions = {},
): void {
    const easeEndStop = clamp(options.easeEndStop ?? 1, 0.05, 1);
    const steps = Math.max(2, Math.round(options.steps ?? OVERLAY_GRADIENT_STEPS));
    const start = parseRgbaColor(startColor);
    const end = parseRgbaColor(endColor);
    if (!start || !end) {
        gradient.addColorStop(0, startColor);
        gradient.addColorStop(easeEndStop, endColor);
        if (easeEndStop < 1) gradient.addColorStop(1, endColor);
        return;
    }

    // Avoid muddying RGB when fading between a fully transparent color and a tinted one.
    const startRgb: [number, number, number] = start[3] === 0 ? [end[0], end[1], end[2]] : [start[0], start[1], start[2]];
    const endRgb: [number, number, number] = end[3] === 0 ? [start[0], start[1], start[2]] : [end[0], end[1], end[2]];

    for (let i = 0; i <= steps; i += 1) {
        const t = i / steps;
        const offset = t * easeEndStop;
        if (i === 0) {
            gradient.addColorStop(0, startColor);
        } else if (i === steps) {
            gradient.addColorStop(easeEndStop, endColor);
        } else {
            const eased = smootherstep(t);
            const r = Math.round(startRgb[0] + (endRgb[0] - startRgb[0]) * eased);
            const g = Math.round(startRgb[1] + (endRgb[1] - startRgb[1]) * eased);
            const b = Math.round(startRgb[2] + (endRgb[2] - startRgb[2]) * eased);
            const a = Number((start[3] + (end[3] - start[3]) * eased).toFixed(4));
            gradient.addColorStop(offset, `rgba(${r},${g},${b},${a})`);
        }
    }
    if (easeEndStop < 1) gradient.addColorStop(1, endColor);
}

/**
 * Returns a stable placeholder value for width/fit calculations.
 * Uses wide digits to avoid per-frame resize/jitter when real values change.
 */
export function getStableMetricValue(labelOrKey: string): string {
    switch (labelOrKey.toLowerCase()) {
        case 'pace':
            return '88:88';
        case 'heart rate':
        case 'heartrate':
        case 'heart':
        case 'hr':
            return '188';
        case 'distance':
        case 'dist':
            return '88.8';
        case 'time':
        case 'elapsed':
            return '88:88:88';
        default:
            return '888';
    }
}
