import type { ExtendedOverlayConfig, MetricItem } from '../../core/types';
import type { OverlayContext2D } from '../overlayUtils';
import {
    clamp,
    drawTrackedText,
    fontWeightValue,
    getStableMetricValue,
    measureTrackedTextWidth,
} from '../overlayUtils';

const GRADIENT_EASE_END_STOP = 0.75;
const GRADIENT_EASE_STEPS = 12;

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

function addSmoothGradientStops(
    gradient: CanvasGradient,
    startColor: string,
    endColor: string,
): void {
    const start = parseRgbaColor(startColor);
    const end = parseRgbaColor(endColor);
    if (!start || !end) {
        gradient.addColorStop(0, startColor);
        gradient.addColorStop(GRADIENT_EASE_END_STOP, endColor);
        gradient.addColorStop(1, endColor);
        return;
    }

    // Avoid muddying RGB when fading from a fully transparent color into a tinted one.
    const startRgb: [number, number, number] = start[3] === 0 ? [end[0], end[1], end[2]] : [start[0], start[1], start[2]];
    const endRgb: [number, number, number] = end[3] === 0 ? [start[0], start[1], start[2]] : [end[0], end[1], end[2]];

    for (let i = 0; i <= GRADIENT_EASE_STEPS; i += 1) {
        const t = i / GRADIENT_EASE_STEPS;
        const offset = t * GRADIENT_EASE_END_STOP;
        if (i === 0) {
            gradient.addColorStop(0, startColor);
        } else if (i === GRADIENT_EASE_STEPS) {
            gradient.addColorStop(GRADIENT_EASE_END_STOP, endColor);
        } else {
            const eased = smootherstep(t);
            const r = Math.round(startRgb[0] + (endRgb[0] - startRgb[0]) * eased);
            const g = Math.round(startRgb[1] + (endRgb[1] - startRgb[1]) * eased);
            const b = Math.round(startRgb[2] + (endRgb[2] - startRgb[2]) * eased);
            const a = Number((start[3] + (end[3] - start[3]) * eased).toFixed(4));
            gradient.addColorStop(offset, `rgba(${r},${g},${b},${a})`);
        }
    }
    gradient.addColorStop(1, endColor);
}

/** A bottom strip with balanced rows for dense portrait configurations. */
export function renderHorizonLayout(
    ctx: OverlayContext2D,
    metrics: MetricItem[],
    w: number,
    h: number,
    config: ExtendedOverlayConfig,
): void {
    if (!metrics.length || w <= 0 || h <= 0) return;

    ctx.save();
    ctx.letterSpacing = '0px';
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
    const shortSide = Math.min(w, h);
    const padding = shortSide * 0.045;
    const rows = w <= h ? Math.ceil(metrics.length / 3) : Math.ceil(metrics.length / 6);
    const columns = Math.ceil(metrics.length / rows);
    const columnWidth = (w - padding * 2) / columns;
    const availableWidth = columnWidth * 0.84;
    const fontFamily = config.fontFamily;
    const valueWeight = fontWeightValue(config.valueFontWeight || 'bold');
    const labelWeight = 600;
    const unitWeight = 500;
    const labelsVisible = config.labelStyle !== 'hidden';
    const sizeScale = clamp((config.fontSizePercent || 2.4) / 2.4, 0.5, 2);
    const valueScale = clamp(config.valueSizeMultiplier / 2.5, 0.5, 2);
    const labelScale = clamp(config.labelSizeMultiplier / 0.52, 0.5, 1.5);
    const labelTracking = clamp(config.labelLetterSpacing, 0, 0.2);
    const lineSpacing = clamp(config.lineSpacing, 0.8, 1.8);
    let valueSize = Math.min(shortSide * 0.065 * sizeScale * valueScale, h * 0.13 / rows);
    let labelSize = labelsVisible ? Math.max(10, shortSide * 0.027 * sizeScale * labelScale) : 0;
    let unitSize = Math.max(9, labelSize * 0.84);

    // Reserve stable widths, but also measure actual long values and every label.
    let valueWidth = 0;
    let labelWidth = 0;
    let unitWidth = 0;
    for (const metric of metrics) {
        ctx.font = `${valueWeight} ${valueSize}px ${fontFamily}`;
        valueWidth = Math.max(valueWidth, ctx.measureText(metric.value).width,
            ctx.measureText(getStableMetricValue(metric.label)).width);
        if (labelsVisible) {
            ctx.font = `${labelWeight} ${labelSize}px ${fontFamily}`;
            labelWidth = Math.max(labelWidth, measureTrackedTextWidth(
                ctx,
                metric.label.toUpperCase(),
                labelTracking,
                labelSize,
            ));
        }
        ctx.font = `${unitWeight} ${unitSize}px ${fontFamily}`;
        unitWidth = Math.max(unitWidth, ctx.measureText(metric.unit).width);
    }
    valueSize *= Math.min(1, availableWidth / Math.max(1, valueWidth));
    if (labelsVisible) labelSize *= Math.min(1, availableWidth / Math.max(1, labelWidth));
    unitSize *= Math.min(1, availableWidth / Math.max(1, unitWidth));

    const gap = Math.max(2, shortSide * 0.012 * lineSpacing);
    const labelGap = labelsVisible ? gap : 0;
    const rowGap = shortSide * 0.035 * lineSpacing;
    const contentHeight = labelSize + valueSize + unitSize + labelGap + gap;
    const totalHeight = rows * contentHeight + (rows - 1) * rowGap;
    const top = h - padding - totalHeight;
    // Keep the backdrop anchored above the top row and ease with C2 smootherstep
    // so both the top edge and bottom transition blend softly without banding.
    const topBackdropPadding = Math.max(padding * 0.65, shortSide * 0.025);
    const solidStartY = Math.max(0, top - topBackdropPadding);
    const fadeHeight = Math.max(shortSide * 0.16, totalHeight * 0.35);
    const useGradient = config.gradientBackground !== false;
    const backgroundTop = useGradient ? Math.max(0, solidStartY - fadeHeight) : solidStartY;
    const backgroundHeight = h - backgroundTop;

    ctx.globalAlpha = Math.max(0, Math.min(1, config.backgroundOpacity));
    if (useGradient) {
        const gradient = ctx.createLinearGradient(0, backgroundTop, 0, h);
        const startColor = config.gradientStartColor || 'rgba(0,0,0,0)';
        const endColor = config.gradientEndColor || 'rgba(0,0,0,0.9)';
        addSmoothGradientStops(gradient, startColor, endColor);
        ctx.fillStyle = gradient;
    } else {
        ctx.fillStyle = config.backgroundColor || '#000000';
    }
    ctx.fillRect(0, backgroundTop, w, backgroundHeight);
    ctx.globalAlpha = 1;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    for (let row = 0; row < rows; row++) {
        const rowMetrics = metrics.slice(row * columns, (row + 1) * columns);
        const rowLeft = (w - rowMetrics.length * columnWidth) / 2;
        const y = top + row * (contentHeight + rowGap);
        for (let column = 0; column < rowMetrics.length; column++) {
            const metric = rowMetrics[column]!;
            const x = rowLeft + columnWidth * (column + 0.5);
            if (column > 0) {
                ctx.save();
                ctx.shadowBlur = 0;
                ctx.strokeStyle = config.textColor;
                ctx.globalAlpha = 0.18;
                ctx.lineWidth = Math.max(1, shortSide / 1080);
                ctx.beginPath();
                ctx.moveTo(rowLeft + columnWidth * column, y);
                ctx.lineTo(rowLeft + columnWidth * column, y + contentHeight);
                ctx.stroke();
                ctx.restore();
            }
            ctx.fillStyle = config.textColor;
            if (labelsVisible) {
                const label = metric.label.toUpperCase();
                ctx.font = `${labelWeight} ${labelSize}px ${fontFamily}`;
                const labelWidthAtSize = measureTrackedTextWidth(ctx, label, labelTracking, labelSize);
                ctx.textAlign = 'left';
                drawTrackedText(ctx, label, x - labelWidthAtSize / 2, y, labelTracking, labelSize);
                ctx.textAlign = 'center';
            }
            ctx.font = `${valueWeight} ${valueSize}px ${fontFamily}`;
            ctx.fillText(metric.value, x, y + labelSize + labelGap);
            if (metric.unit) {
                ctx.font = `${unitWeight} ${unitSize}px ${fontFamily}`;
                ctx.fillText(metric.unit, x, y + labelSize + labelGap + valueSize + gap);
            }
        }
    }
    ctx.restore();
}
