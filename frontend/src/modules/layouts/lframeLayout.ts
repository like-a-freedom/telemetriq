import type { ExtendedOverlayConfig, MetricItem, TelemetryFrame } from '../../core/types';
import type { OverlayContext2D } from '../overlayUtils';
import { clamp, getStableMetricValue } from '../overlayUtils';

interface TrackedGlyph {
    character: string;
    offset: number;
}

interface TrackedLabelLayout {
    glyphs: TrackedGlyph[];
    minLeft: number;
    maxRight: number;
    width: number;
}

// Keep adjacent glyphs apart when an engine reports ink bounds wider than advance
// (observed in Firefox at small sizes) and share the exact layout between fit and draw.
function layoutTrackedLabel(
    ctx: OverlayContext2D,
    label: string,
    tracking: number,
    fontSize: number,
): TrackedLabelLayout {
    if (!label) {
        return { glyphs: [], minLeft: 0, maxRight: 0, width: 0 };
    }
    const spacing = fontSize * tracking;
    let advance = 0;
    let minLeft = Infinity;
    let right = -Infinity;
    const glyphs: TrackedGlyph[] = [];
    for (const character of Array.from(label)) {
        const metrics = ctx.measureText(character);
        const inkLeft = Number.isFinite(metrics.actualBoundingBoxLeft) ? metrics.actualBoundingBoxLeft : 0;
        const inkRight = Number.isFinite(metrics.actualBoundingBoxRight) ? metrics.actualBoundingBoxRight : metrics.width;
        const offset = glyphs.length === 0 ? 0 : Math.max(advance, right + inkLeft + 0.1);
        minLeft = Math.min(minLeft, offset - inkLeft);
        right = offset + inkRight;
        advance = offset + metrics.width + spacing;
        glyphs.push({ character, offset });
    }
    const maxRight = Math.max(right, advance - spacing);
    const leftBound = Number.isFinite(minLeft) ? Math.min(0, minLeft) : 0;
    return {
        glyphs,
        minLeft: leftBound,
        maxRight,
        width: maxRight - leftBound,
    };
}

function drawTrackedLabel(
    ctx: OverlayContext2D,
    label: string,
    x: number,
    y: number,
    tracking: number,
    fontSize: number,
    outline: boolean,
): void {
    const layout = layoutTrackedLabel(ctx, label, tracking, fontSize);
    if (!layout.glyphs.length) return;
    const left = x - (layout.minLeft + layout.maxRight) / 2;
    if (outline) {
        for (const { character, offset } of layout.glyphs) {
            ctx.strokeText(character, left + offset, y);
        }
    }
    for (const { character, offset } of layout.glyphs) {
        ctx.fillText(character, left + offset, y);
    }
}

/** A transparent corner frame with measured, responsive metric rows. */
export function renderLFrameLayout(
    ctx: OverlayContext2D,
    metrics: MetricItem[],
    _frame: TelemetryFrame,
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
    const padding = shortSide * 0.065;
    const rows = w <= h ? Math.ceil(metrics.length / 3) : Math.ceil(metrics.length / 6);
    const columns = Math.ceil(metrics.length / rows);
    const columnWidth = (w - padding * 2) / columns;
    const availableWidth = columnWidth * 0.84;
    const fontFamily = config.fontFamily;
    const weight = config.valueFontWeight === 'bold' ? 600 : 500;
    const labelsVisible = config.labelStyle !== 'hidden';
    const sizeScale = clamp((config.fontSizePercent || 2) / 2, 0.5, 2);
    const valueScale = clamp(config.valueSizeMultiplier / 3, 0.5, 2);
    const labelScale = clamp(config.labelSizeMultiplier / 0.52, 0.5, 1.5);
    const labelTracking = clamp(config.labelLetterSpacing, 0, 0.2);
    const lineSpacing = clamp(config.lineSpacing, 0.8, 1.8);
    let valueSize = Math.min(shortSide * 0.065 * sizeScale * valueScale, h * 0.13 / rows);
    let labelSize = labelsVisible ? Math.max(10, shortSide * 0.028 * sizeScale * labelScale) : 0;
    let unitSize = Math.max(8, labelSize * 0.84);

    // Reserve stable widths, but also measure actual long values and every label.
    let valueWidth = 0;
    let labelWidth = 0;
    let unitWidth = 0;
    for (const metric of metrics) {
        ctx.font = `${weight} ${valueSize}px ${fontFamily}`;
        valueWidth = Math.max(valueWidth, ctx.measureText(metric.value).width,
            ctx.measureText(getStableMetricValue(metric.label)).width);
        if (labelsVisible) {
            ctx.font = `600 ${labelSize}px ${fontFamily}`;
            labelWidth = Math.max(labelWidth, layoutTrackedLabel(
                ctx,
                metric.label.toUpperCase(),
                labelTracking,
                labelSize,
            ).width);
        }
        ctx.font = `500 ${unitSize}px ${fontFamily}`;
        unitWidth = Math.max(unitWidth, ctx.measureText(metric.unit).width);
    }
    valueSize *= Math.min(1, availableWidth / Math.max(1, valueWidth));
    if (labelsVisible) {
        labelSize *= Math.min(1, availableWidth / Math.max(1, labelWidth));
        // Re-measure once at the fitted size in case hinting makes ink bounds non-linear.
        let fittedLabelWidth = 0;
        ctx.font = `600 ${labelSize}px ${fontFamily}`;
        for (const metric of metrics) {
            fittedLabelWidth = Math.max(fittedLabelWidth, layoutTrackedLabel(
                ctx,
                metric.label.toUpperCase(),
                labelTracking,
                labelSize,
            ).width);
        }
        if (fittedLabelWidth > availableWidth) {
            labelSize *= availableWidth / fittedLabelWidth;
        }
    }
    unitSize *= Math.min(1, availableWidth / Math.max(1, unitWidth));

    const gap = Math.max(2, shortSide * 0.012 * lineSpacing);
    const labelGap = labelsVisible ? gap : 0;
    const rowGap = shortSide * 0.035 * lineSpacing;
    const contentHeight = labelSize + valueSize + unitSize + labelGap + gap;
    const totalHeight = rows * contentHeight + (rows - 1) * rowGap;
    const top = h - padding - totalHeight;
    ctx.strokeStyle = config.textShadowColor || 'rgba(0,0,0,0.85)';
    ctx.lineWidth = Math.max(0.8, shortSide * 0.0013);
    ctx.lineJoin = 'round';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    for (let row = 0; row < rows; row++) {
        const rowMetrics = metrics.slice(row * columns, (row + 1) * columns);
        const rowLeft = (w - rowMetrics.length * columnWidth) / 2;
        const y = top + row * (contentHeight + rowGap);
        for (let column = 0; column < rowMetrics.length; column++) {
            const metric = rowMetrics[column]!;
            const x = rowLeft + columnWidth * (column + 0.5);
            ctx.fillStyle = config.textColor;
            if (labelsVisible) {
                const label = metric.label.toUpperCase();
                ctx.font = `600 ${labelSize}px ${fontFamily}`;
                ctx.textAlign = 'left';
                drawTrackedLabel(
                    ctx,
                    label,
                    x,
                    y,
                    labelTracking,
                    labelSize,
                    config.textShadow,
                );
                ctx.textAlign = 'center';
            }
            ctx.font = `${weight} ${valueSize}px ${fontFamily}`;
            if (config.textShadow) ctx.strokeText(metric.value, x, y + labelSize + labelGap);
            ctx.fillText(metric.value, x, y + labelSize + labelGap);
            if (metric.unit) {
                ctx.font = `500 ${unitSize}px ${fontFamily}`;
                if (config.textShadow) ctx.strokeText(metric.unit, x, y + labelSize + labelGap + valueSize + gap);
                ctx.fillText(metric.unit, x, y + labelSize + labelGap + valueSize + gap);
            }
        }
    }
    const inset = padding * 0.45;
    ctx.beginPath();
    ctx.moveTo(inset, top - gap);
    ctx.lineTo(inset, h - inset);
    ctx.lineTo(w - inset, h - inset);
    ctx.strokeStyle = config.accentColor || config.textColor;
    ctx.lineWidth = Math.max(0.7, shortSide * 0.001);
    ctx.stroke();
    ctx.restore();
}
