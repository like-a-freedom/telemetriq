import type { TelemetryFrame, ExtendedOverlayConfig, VideoMeta } from '../../core/types';
import {
    getInterpolatedHeartRateHistory,
    getInterpolatedElevationHistory,
    getTelemetryAtTime,
    TRAIL_RUN_GRAPH_LOOKBACK_SECONDS,
    TRAIL_RUN_GRAPH_SAMPLE_COUNT,
} from '../telemetryCore';
import { renderOverlay, type OverlayRenderContext } from '../overlayRenderer';
import { getGhostRunRoute } from '../ghostRunRoute';
import { drawVideoFrameWithRotation, normalizeVideoRotation, type VideoRotation } from './frameOrientation';
import type { YuvOverlayCompositor } from './yuvOverlayCompositor';

const TRAIL_RUN_GRAPH_QUANTIZE_HZ = 4;

type RotatedOverlayScratch = {
    canvas: OffscreenCanvas;
    ctx: OffscreenCanvasRenderingContext2D;
    width: number;
    height: number;
};

const rotatedOverlayScratch = new WeakMap<OffscreenCanvasRenderingContext2D, RotatedOverlayScratch>();

function getRotatedOverlayScratch(
    targetCtx: OffscreenCanvasRenderingContext2D,
    width: number,
    height: number,
): RotatedOverlayScratch | null {
    const existing = rotatedOverlayScratch.get(targetCtx);
    if (existing && existing.width === width && existing.height === height) {
        return existing;
    }
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const entry = { canvas, ctx, width, height };
    rotatedOverlayScratch.set(targetCtx, entry);
    return entry;
}

export interface RenderFrameParams {
    frame: VideoFrame;
    canvas: OffscreenCanvas;
    ctx: OffscreenCanvasRenderingContext2D;
    videoMeta: VideoMeta;
    displayWidth?: number;
    displayHeight?: number;
    videoRotation?: 0 | 90 | 180 | 270;
    /** When non-zero, output track carries MP4 rotation metadata and encoder uses coded orientation. */
    encodeRotation?: VideoRotation;
    telemetryFrames: TelemetryFrame[];
    safeSyncOffsetSeconds: number;
    config: ExtendedOverlayConfig;
    encoder: VideoEncoder;
    gopFrames: number;
    encodedFrameCount: number;
    yuvCompositor?: YuvOverlayCompositor;
}

function needsTrailRunHistory(config: ExtendedOverlayConfig): boolean {
    return config.layoutMode === 'trail-run' || config.templateId === 'trail-run';
}

function drawOverlayRotatedOnCanvas(
    ctx: OffscreenCanvasRenderingContext2D,
    overlayCanvas: OffscreenCanvas,
    codedWidth: number,
    codedHeight: number,
    rotation: VideoRotation,
): void {
    ctx.save();
    if (rotation === 90) {
        ctx.translate(0, codedHeight);
        ctx.rotate(-Math.PI / 2);
    } else if (rotation === 180) {
        ctx.translate(codedWidth, codedHeight);
        ctx.rotate(Math.PI);
    } else if (rotation === 270) {
        ctx.translate(codedWidth, 0);
        ctx.rotate(Math.PI / 2);
    }
    ctx.drawImage(overlayCanvas, 0, 0);
    ctx.restore();
}

export async function renderAndEncodeFrame(params: RenderFrameParams): Promise<void> {
    const {
        frame, canvas, ctx, videoMeta, videoRotation, encodeRotation, telemetryFrames,
        safeSyncOffsetSeconds, config, encoder, gopFrames, encodedFrameCount, yuvCompositor,
    } = params;

    const displayWidth = params.displayWidth ?? videoMeta.width;
    const displayHeight = params.displayHeight ?? videoMeta.height;
    const normalizedEncodeRotation = normalizeVideoRotation(encodeRotation);

    const videoTimeSec = (frame.timestamp ?? 0) / 1_000_000;
    const telemetry = getTelemetryAtTime(
        telemetryFrames,
        videoTimeSec,
        safeSyncOffsetSeconds,
        videoMeta.duration,
    );

    const includeTrailHistory = telemetry !== null && needsTrailRunHistory(config);
    // Quantize 60s trail-run history lookups to 4 Hz (0.4% of graph width) so
    // the overlay cache hits ~93% of frames instead of redrawing 60 times/sec.
    const graphTimeSec = Math.floor(videoTimeSec * TRAIL_RUN_GRAPH_QUANTIZE_HZ) / TRAIL_RUN_GRAPH_QUANTIZE_HZ;
    const hrHistory = includeTrailHistory
        ? getInterpolatedHeartRateHistory(
            telemetryFrames,
            graphTimeSec,
            safeSyncOffsetSeconds,
            TRAIL_RUN_GRAPH_LOOKBACK_SECONDS,
            TRAIL_RUN_GRAPH_SAMPLE_COUNT,
        )
        : undefined;

    const elevationHistory = includeTrailHistory
        ? getInterpolatedElevationHistory(
            telemetryFrames,
            graphTimeSec,
            safeSyncOffsetSeconds,
            TRAIL_RUN_GRAPH_LOOKBACK_SECONDS,
            TRAIL_RUN_GRAPH_SAMPLE_COUNT,
        )
        : undefined;

    const renderContext: OverlayRenderContext = {
        hrHistory,
        elevationHistory,
        ghostRoute: config.layoutMode === 'ghost-run' ? getGhostRunRoute(telemetryFrames) : undefined,
        destinationHasBaseFrame: true,
    };

    const forceKeyFrame = encodedFrameCount === 0 || (gopFrames > 0 && encodedFrameCount % gopFrames === 0);

    // Fast path: blend dirty overlay spans directly onto decoded NV12/I420 planes,
    // bypassing Canvas 2D drawImage + new VideoFrame(canvas) GPU readback stalls.
    if (yuvCompositor) {
        const directFrame = await yuvCompositor.tryCompositeFrame(frame, telemetry, renderContext);
        if (directFrame) {
            frame.close();
            try {
                if (forceKeyFrame) {
                    encoder.encode(directFrame, { keyFrame: true });
                } else {
                    encoder.encode(directFrame);
                }
            } finally {
                directFrame.close();
            }
            return;
        }
    }

    if (normalizedEncodeRotation !== 0) {
        drawVideoFrameWithRotation(ctx, frame, videoMeta.width, videoMeta.height, 0);
        if (telemetry) {
            const scratch = getRotatedOverlayScratch(ctx, displayWidth, displayHeight);
            if (scratch) {
                scratch.ctx.clearRect(0, 0, displayWidth, displayHeight);
                await renderOverlay(scratch.ctx, telemetry, displayWidth, displayHeight, config, {
                    ...renderContext,
                    destinationHasBaseFrame: false,
                });
                drawOverlayRotatedOnCanvas(ctx, scratch.canvas, videoMeta.width, videoMeta.height, normalizedEncodeRotation);
            }
        }
    } else {
        drawVideoFrameWithRotation(ctx, frame, videoMeta.width, videoMeta.height, videoRotation);
        if (telemetry) {
            await renderOverlay(ctx, telemetry, videoMeta.width, videoMeta.height, config, renderContext);
        }
    }

    const newFrame = new VideoFrame(canvas, {
        timestamp: frame.timestamp,
        duration: frame.duration ?? undefined,
    });
    frame.close();

    if (forceKeyFrame) {
        encoder.encode(newFrame, { keyFrame: true });
    } else {
        encoder.encode(newFrame);
    }
    newFrame.close();
}

export function sampleTimestampUs(sample: { cts: number; timescale: number }): number {
    const timestamp = (sample.cts / sample.timescale) * 1_000_000;
    return Number.isFinite(timestamp) ? Math.max(0, Math.round(timestamp)) : 0;
}

export function createVideoChunk(sample: { cts: number; duration: number; timescale: number; is_rap: boolean; data: ArrayBuffer }): EncodedVideoChunk {
    const durationUs = (sample.duration / sample.timescale) * 1_000_000;
    const sanitizedDurationUs = Number.isFinite(durationUs)
        ? Math.max(1, Math.round(durationUs))
        : 1;

    return new EncodedVideoChunk({
        type: sample.is_rap ? 'key' : 'delta',
        timestamp: sampleTimestampUs(sample),
        duration: sanitizedDurationUs,
        data: new Uint8Array(sample.data),
    });
}

export function closeCodec(codec: VideoDecoder | VideoEncoder, name: string): void {
    if (codec.state !== 'closed') {
        try {
            codec.close();
        } catch (error) {
            console.warn(`${name} close failed`, error);
        }
    }
}
