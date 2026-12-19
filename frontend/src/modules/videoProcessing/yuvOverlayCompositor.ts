import type { ExtendedOverlayConfig, TelemetryFrame } from '../../core/types';
import {
    buildOverlayCacheKey,
    renderOverlay,
    type OverlayRenderContext,
} from '../overlayRenderer';
import { normalizeVideoRotation, type VideoRotation } from './frameOrientation';

export type SupportedYuvFormat = 'NV12' | 'I420';

export interface YuvSpan {
    /** Even starting row in luma space (covers rows y and y + 1). */
    y: number;
    /** Even starting column in luma space (inclusive). */
    x0: number;
    /** Even ending column in luma space (exclusive). */
    x1: number;
    /** Start index in the packed luma arrays for row y (row y+1 starts at yOffset + spanWidth). */
    yOffset: number;
    /** Start index in the packed chroma arrays for chroma row y >> 1. */
    uvOffset: number;
}

export interface PackedYuvOverlay {
    width: number;
    height: number;
    fullRange: boolean;
    matrix: string;
    spans: YuvSpan[];
    yPremul: Uint16Array;
    yInvA: Uint16Array;
    uPremul: Uint16Array;
    vPremul: Uint16Array;
    uvInvA: Uint16Array;
}

export interface YuvOverlayCompositor {
    /**
     * Try to composite `telemetry` directly onto a decoded YUV VideoFrame and return
     * a new VideoFrame ready for encoding, or `null` when Canvas 2D fallback should be used.
     * Does NOT close `frame`; caller retains ownership.
     */
    tryCompositeFrame(
        frame: VideoFrame,
        telemetry: TelemetryFrame | null,
        renderContext: OverlayRenderContext,
    ): Promise<VideoFrame | null>;
}

const SPAN_MERGE_GAP_PX = 32;

export function getCodedDimensions(
    displayWidth: number,
    displayHeight: number,
    rotation: VideoRotation,
): { codedWidth: number; codedHeight: number } {
    if (rotation === 90 || rotation === 270) {
        return { codedWidth: displayHeight, codedHeight: displayWidth };
    }
    return { codedWidth: displayWidth, codedHeight: displayHeight };
}

export function supportsDirectYuvFrame(
    frame: VideoFrame,
    expectedCodedWidth: number,
    expectedCodedHeight: number,
): frame is VideoFrame & { format: SupportedYuvFormat } {
    const format = frame.format;
    if (format !== 'NV12' && format !== 'I420') return false;
    if (typeof frame.copyTo !== 'function' || typeof frame.allocationSize !== 'function') return false;

    const codedWidth = frame.codedWidth;
    const codedHeight = frame.codedHeight;
    if (codedWidth !== expectedCodedWidth || codedHeight !== expectedCodedHeight) return false;
    if (codedWidth < 2 || codedHeight < 2 || (codedWidth & 1) !== 0 || (codedHeight & 1) !== 0) return false;

    const visibleRect = frame.visibleRect;
    if (visibleRect) {
        if (
            visibleRect.x !== 0
            || visibleRect.y !== 0
            || visibleRect.width !== codedWidth
            || visibleRect.height !== codedHeight
        ) {
            return false;
        }
    }

    return true;
}

function getYuvMatrixCoefficients(matrix: string): { kr: number; kg: number; kb: number } {
    if (matrix === 'smpte170m' || matrix === 'bt470bg') {
        return { kr: 0.299, kg: 0.587, kb: 0.114 };
    }
    if (matrix === 'bt2020-ncl') {
        return { kr: 0.2627, kg: 0.678, kb: 0.0593 };
    }
    // Default BT.709
    return { kr: 0.2126, kg: 0.7152, kb: 0.0722 };
}

/**
 * Pack only non-transparent 2-row horizontal spans of an RGBA overlay image into
 * fixed-point premultiplied YUV+alpha tables for fast per-frame NV12/I420 blending.
 */
export function buildPackedYuvOverlay(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    fullRange: boolean,
    matrix: string,
): PackedYuvOverlay | null {
    if (width < 2 || height < 2 || (width & 1) !== 0 || (height & 1) !== 0) return null;
    if (rgba.byteLength < width * height * 4) return null;

    const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);
    const spans: YuvSpan[] = [];
    let totalY = 0;
    let totalUv = 0;

    const halfWidth = width >> 1;
    for (let y = 0; y < height; y += 2) {
        const row0 = y * width;
        const row1 = (y + 1) * width;
        let spanStart = -1;
        let spanEnd = -1;

        for (let hx = 0; hx < halfWidth; hx++) {
            const x = hx << 1;
            const hasAlpha = (
                ((u32[row0 + x]! | u32[row0 + x + 1]! | u32[row1 + x]! | u32[row1 + x + 1]!) >>> 24)
            ) !== 0;

            if (hasAlpha) {
                if (spanStart === -1) {
                    spanStart = x;
                } else if (x - spanEnd > SPAN_MERGE_GAP_PX) {
                    const spanW = spanEnd - spanStart;
                    spans.push({
                        y,
                        x0: spanStart,
                        x1: spanEnd,
                        yOffset: totalY,
                        uvOffset: totalUv,
                    });
                    totalY += spanW * 2;
                    totalUv += spanW >> 1;
                    spanStart = x;
                }
                spanEnd = x + 2;
            }
        }

        if (spanStart !== -1) {
            const spanW = spanEnd - spanStart;
            spans.push({
                y,
                x0: spanStart,
                x1: spanEnd,
                yOffset: totalY,
                uvOffset: totalUv,
            });
            totalY += spanW * 2;
            totalUv += spanW >> 1;
        }
    }

    if (spans.length === 0) return null;

    const yPremul = new Uint16Array(totalY);
    const yInvA = new Uint16Array(totalY);
    // Default invA = 256 with premul = 0 makes transparent pixels a branchless identity.
    yInvA.fill(256);

    const uPremul = new Uint16Array(totalUv);
    const vPremul = new Uint16Array(totalUv);
    const uvInvA = new Uint16Array(totalUv);
    uvInvA.fill(256);

    const { kr, kg, kb } = getYuvMatrixCoefficients(matrix);
    const yScale = fullRange ? 1.0 : 219 / 255;
    const yOffsetVal = fullRange ? 0.0 : 16.0;
    const cScale = fullRange ? 1.0 : 224 / 255;
    const cbDiv = 2 * (1 - kb);
    const crDiv = 2 * (1 - kr);

    for (let s = 0; s < spans.length; s++) {
        const span = spans[s]!;
        const spanW = span.x1 - span.x0;
        const y0 = span.y;
        const y1 = y0 + 1;

        for (let rowDelta = 0; rowDelta < 2; rowDelta++) {
            const sy = y0 + rowDelta;
            const srcRowBase = (sy * width + span.x0) * 4;
            const dstRowBase = span.yOffset + rowDelta * spanW;
            for (let dx = 0; dx < spanW; dx++) {
                const si = srcRowBase + dx * 4;
                const a = rgba[si + 3]!;
                if (a === 0) continue;
                const r = rgba[si]!;
                const g = rgba[si + 1]!;
                const b = rgba[si + 2]!;
                const yFloat = yOffsetVal + yScale * (kr * r + kg * g + kb * b);
                const yi = yFloat <= 0 ? 0 : yFloat >= 255 ? 255 : (yFloat + 0.5) | 0;
                const di = dstRowBase + dx;
                const a256 = a + (a >> 7); // maps 0..255 -> 0..256 so >>8 is exact at 0 and 255
                yPremul[di] = yi * a256;
                yInvA[di] = 256 - a256;
            }
        }

        const uvW = spanW >> 1;
        for (let ux = 0; ux < uvW; ux++) {
            const sx0 = span.x0 + (ux << 1);
            const sx1 = sx0 + 1;
            const i00 = (y0 * width + sx0) * 4;
            const i01 = (y0 * width + sx1) * 4;
            const i10 = (y1 * width + sx0) * 4;
            const i11 = (y1 * width + sx1) * 4;
            const a00 = rgba[i00 + 3]!;
            const a01 = rgba[i01 + 3]!;
            const a10 = rgba[i10 + 3]!;
            const a11 = rgba[i11 + 3]!;
            const aSum = a00 + a01 + a10 + a11;
            if (aSum === 0) continue;

            // Alpha-weighted RGB average avoids dark fringing on anti-aliased text edges.
            const r = (rgba[i00]! * a00 + rgba[i01]! * a01 + rgba[i10]! * a10 + rgba[i11]! * a11) / aSum;
            const g = (rgba[i00 + 1]! * a00 + rgba[i01 + 1]! * a01 + rgba[i10 + 1]! * a10 + rgba[i11 + 1]! * a11) / aSum;
            const b = (rgba[i00 + 2]! * a00 + rgba[i01 + 2]! * a01 + rgba[i10 + 2]! * a10 + rgba[i11 + 2]! * a11) / aSum;
            const yRaw = kr * r + kg * g + kb * b;
            const uFloat = 128 + cScale * ((b - yRaw) / cbDiv);
            const vFloat = 128 + cScale * ((r - yRaw) / crDiv);
            const u8 = uFloat <= 0 ? 0 : uFloat >= 255 ? 255 : (uFloat + 0.5) | 0;
            const v8 = vFloat <= 0 ? 0 : vFloat >= 255 ? 255 : (vFloat + 0.5) | 0;
            const aAvg = (aSum + 2) >> 2;
            const a256 = aAvg + (aAvg >> 7);
            const ui = span.uvOffset + ux;
            uPremul[ui] = u8 * a256;
            vPremul[ui] = v8 * a256;
            uvInvA[ui] = 256 - a256;
        }
    }

    return {
        width,
        height,
        fullRange,
        matrix,
        spans,
        yPremul,
        yInvA,
        uPremul,
        vPremul,
        uvInvA,
    };
}

/**
 * Blend a packed overlay in-place onto an NV12 or I420 frame buffer.
 * Untouched pixels remain bit-exact original YUV.
 */
export function blendPackedYuvOverlay(
    buf: Uint8Array,
    format: SupportedYuvFormat,
    layout: readonly PlaneLayout[],
    overlay: PackedYuvOverlay,
): void {
    const yPlane = layout[0];
    if (!yPlane) return;

    const yBase = yPlane.offset;
    const yStride = yPlane.stride;
    const {
        spans,
        yPremul,
        yInvA,
        uPremul,
        vPremul,
        uvInvA,
    } = overlay;

    // Branchless luma (Y) blend — identical for NV12 and I420
    for (let s = 0; s < spans.length; s++) {
        const span = spans[s]!;
        const spanW = span.x1 - span.x0;

        let dst0 = yBase + span.y * yStride + span.x0;
        let src0 = span.yOffset;
        const end0 = src0 + spanW;
        for (; src0 < end0; src0++, dst0++) {
            buf[dst0] = (buf[dst0]! * yInvA[src0]! + yPremul[src0]! + 128) >> 8;
        }

        let dst1 = yBase + (span.y + 1) * yStride + span.x0;
        let src1 = end0;
        const end1 = src1 + spanW;
        for (; src1 < end1; src1++, dst1++) {
            buf[dst1] = (buf[dst1]! * yInvA[src1]! + yPremul[src1]! + 128) >> 8;
        }
    }

    if (format === 'NV12') {
        const uvPlane = layout[1];
        if (!uvPlane) return;
        const uvBase = uvPlane.offset;
        const uvStride = uvPlane.stride;

        for (let s = 0; s < spans.length; s++) {
            const span = spans[s]!;
            const uvW = (span.x1 - span.x0) >> 1;
            let dst = uvBase + (span.y >> 1) * uvStride + span.x0;
            let src = span.uvOffset;
            const end = src + uvW;
            for (; src < end; src++, dst += 2) {
                const inv = uvInvA[src]!;
                buf[dst] = (buf[dst]! * inv + uPremul[src]! + 128) >> 8;
                buf[dst + 1] = (buf[dst + 1]! * inv + vPremul[src]! + 128) >> 8;
            }
        }
        return;
    }

    // I420: separate U (plane 1) and V (plane 2)
    const uPlane = layout[1];
    const vPlane = layout[2];
    if (!uPlane || !vPlane) return;
    const uBase = uPlane.offset;
    const uStride = uPlane.stride;
    const vBase = vPlane.offset;
    const vStride = vPlane.stride;

    for (let s = 0; s < spans.length; s++) {
        const span = spans[s]!;
        const uvW = (span.x1 - span.x0) >> 1;
        const uvRow = span.y >> 1;
        const uvCol = span.x0 >> 1;
        let dstU = uBase + uvRow * uStride + uvCol;
        let dstV = vBase + uvRow * vStride + uvCol;
        let src = span.uvOffset;
        const end = src + uvW;
        for (; src < end; src++, dstU++, dstV++) {
            const inv = uvInvA[src]!;
            buf[dstU] = (buf[dstU]! * inv + uPremul[src]! + 128) >> 8;
            buf[dstV] = (buf[dstV]! * inv + vPremul[src]! + 128) >> 8;
        }
    }
}

export function drawRotatedOverlayCanvas(
    targetCtx: OffscreenCanvasRenderingContext2D,
    sourceCanvas: OffscreenCanvas,
    codedWidth: number,
    codedHeight: number,
    rotation: VideoRotation,
): void {
    targetCtx.save();
    targetCtx.clearRect(0, 0, codedWidth, codedHeight);
    if (rotation === 90) {
        // Video track rotates +90° clockwise on playback, so pre-rotate overlay -90°.
        targetCtx.translate(0, codedHeight);
        targetCtx.rotate(-Math.PI / 2);
    } else if (rotation === 180) {
        targetCtx.translate(codedWidth, codedHeight);
        targetCtx.rotate(Math.PI);
    } else if (rotation === 270) {
        // Video track rotates +270° (-90°) on playback, so pre-rotate overlay +90°.
        targetCtx.translate(codedWidth, 0);
        targetCtx.rotate(Math.PI / 2);
    }
    targetCtx.drawImage(sourceCanvas, 0, 0);
    targetCtx.restore();
}

export function createYuvOverlayCompositor(options: {
    displayWidth: number;
    displayHeight: number;
    rotation?: number;
    config: ExtendedOverlayConfig;
}): YuvOverlayCompositor {
    const rotation = normalizeVideoRotation(options.rotation);
    const { codedWidth, codedHeight } = getCodedDimensions(
        options.displayWidth,
        options.displayHeight,
        rotation,
    );

    let disabled = typeof OffscreenCanvas === 'undefined'
        || typeof VideoFrame === 'undefined'
        || codedWidth < 2
        || codedHeight < 2
        || (codedWidth & 1) !== 0
        || (codedHeight & 1) !== 0;

    let displayCanvas: OffscreenCanvas | null = null;
    let displayCtx: OffscreenCanvasRenderingContext2D | null = null;
    let codedCanvas: OffscreenCanvas | null = null;
    let codedCtx: OffscreenCanvasRenderingContext2D | null = null;
    let frameBuffer: Uint8Array | null = null;
    let cachedKey: string | null = null;
    let cachedOverlay: PackedYuvOverlay | null = null;

    const ensureCanvases = (): boolean => {
        if (displayCtx && codedCtx) return true;
        try {
            if (rotation === 0) {
                displayCanvas = new OffscreenCanvas(options.displayWidth, options.displayHeight);
                displayCtx = displayCanvas.getContext('2d', { willReadFrequently: true });
                codedCanvas = displayCanvas;
                codedCtx = displayCtx;
            } else {
                displayCanvas = new OffscreenCanvas(options.displayWidth, options.displayHeight);
                displayCtx = displayCanvas.getContext('2d');
                codedCanvas = new OffscreenCanvas(codedWidth, codedHeight);
                codedCtx = codedCanvas.getContext('2d', { willReadFrequently: true });
            }
            if (!displayCtx || !codedCtx || typeof codedCtx.getImageData !== 'function') {
                disabled = true;
                return false;
            }
            return true;
        } catch {
            disabled = true;
            return false;
        }
    };

    const getOrBuildOverlay = async (
        telemetry: TelemetryFrame,
        renderContext: OverlayRenderContext,
        fullRange: boolean,
        matrix: string,
    ): Promise<PackedYuvOverlay | null> => {
        const baseKey = buildOverlayCacheKey(
            telemetry,
            options.displayWidth,
            options.displayHeight,
            options.config,
            renderContext,
        );
        const fullKey = `${baseKey}|${fullRange ? 1 : 0}|${matrix}`;
        if (baseKey !== null && fullKey === cachedKey) {
            return cachedOverlay;
        }

        if (!ensureCanvases() || !displayCtx || !codedCtx || !displayCanvas) return null;

        displayCtx.clearRect(0, 0, options.displayWidth, options.displayHeight);
        await renderOverlay(
            displayCtx,
            telemetry,
            options.displayWidth,
            options.displayHeight,
            options.config,
            renderContext,
        );

        if (rotation !== 0) {
            drawRotatedOverlayCanvas(codedCtx, displayCanvas, codedWidth, codedHeight, rotation);
        }

        const imageData = codedCtx.getImageData(0, 0, codedWidth, codedHeight);
        const packed = buildPackedYuvOverlay(imageData.data, codedWidth, codedHeight, fullRange, matrix);

        cachedKey = baseKey !== null ? fullKey : null;
        cachedOverlay = packed;
        return packed;
    };

    return {
        async tryCompositeFrame(
            frame: VideoFrame,
            telemetry: TelemetryFrame | null,
            renderContext: OverlayRenderContext,
        ): Promise<VideoFrame | null> {
            if (disabled) return null;
            if (!supportsDirectYuvFrame(frame, codedWidth, codedHeight)) return null;

            const fullRange = frame.colorSpace?.fullRange ?? true;
            const matrix = frame.colorSpace?.matrix ?? 'bt709';

            const overlay = telemetry
                ? await getOrBuildOverlay(telemetry, renderContext, fullRange, matrix)
                : null;

            // When there is no overlay to draw on this frame, skip copyTo + blend
            // completely and clone the decoded VideoFrame directly if supported.
            if (!overlay) {
                if (typeof frame.clone === 'function') {
                    try {
                        return frame.clone();
                    } catch {
                        // Fall through to copyTo path below.
                    }
                }
            }

            try {
                const requiredSize = frame.allocationSize();
                if (!frameBuffer || frameBuffer.byteLength < requiredSize) {
                    frameBuffer = new Uint8Array(requiredSize);
                }
                const targetView = frameBuffer.byteLength === requiredSize
                    ? frameBuffer
                    : frameBuffer.subarray(0, requiredSize);
                const layout = await frame.copyTo(targetView);

                if (overlay) {
                    blendPackedYuvOverlay(targetView, frame.format, layout, overlay);
                }

                const colorSpace: VideoColorSpaceInit = {
                    primaries: frame.colorSpace?.primaries ?? 'bt709',
                    transfer: frame.colorSpace?.transfer ?? 'iec61966-2-1',
                    matrix: frame.colorSpace?.matrix ?? 'bt709',
                    fullRange,
                };

                return new VideoFrame(targetView, {
                    format: frame.format,
                    codedWidth: frame.codedWidth,
                    codedHeight: frame.codedHeight,
                    timestamp: frame.timestamp,
                    duration: frame.duration ?? undefined,
                    colorSpace,
                    layout,
                });
            } catch {
                disabled = true;
                return null;
            }
        },
    };
}
