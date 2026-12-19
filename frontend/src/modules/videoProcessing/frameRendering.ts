import type { TelemetryFrame, ExtendedOverlayConfig, VideoMeta } from '../../core/types';
import {
    getInterpolatedHeartRateHistory,
    getInterpolatedElevationHistory,
    getTelemetryAtTime,
    TRAIL_RUN_GRAPH_LOOKBACK_SECONDS,
    TRAIL_RUN_GRAPH_SAMPLE_COUNT,
} from '../telemetryCore';
import { renderOverlay } from '../overlayRenderer';
import { getGhostRunRoute } from '../ghostRunRoute';
import { drawVideoFrameWithRotation } from './frameOrientation';

export interface RenderFrameParams {
    frame: VideoFrame;
    canvas: OffscreenCanvas;
    ctx: OffscreenCanvasRenderingContext2D;
    videoMeta: VideoMeta;
    videoRotation?: 0 | 90 | 180 | 270;
    telemetryFrames: TelemetryFrame[];
    safeSyncOffsetSeconds: number;
    config: ExtendedOverlayConfig;
    encoder: VideoEncoder;
    gopFrames: number;
    encodedFrameCount: number;
}

function needsTrailRunHistory(config: ExtendedOverlayConfig): boolean {
    return config.layoutMode === 'trail-run' || config.templateId === 'trail-run';
}

export async function renderAndEncodeFrame(params: RenderFrameParams): Promise<void> {
    const {
        frame, canvas, ctx, videoMeta, videoRotation, telemetryFrames,
        safeSyncOffsetSeconds, config, encoder, gopFrames, encodedFrameCount,
    } = params;

    const videoTimeSec = (frame.timestamp ?? 0) / 1_000_000;
    const telemetry = getTelemetryAtTime(
        telemetryFrames,
        videoTimeSec,
        safeSyncOffsetSeconds,
        videoMeta.duration,
    );

    const includeTrailHistory = telemetry !== null && needsTrailRunHistory(config);
    const hrHistory = includeTrailHistory
        ? getInterpolatedHeartRateHistory(
            telemetryFrames,
            videoTimeSec,
            safeSyncOffsetSeconds,
            TRAIL_RUN_GRAPH_LOOKBACK_SECONDS,
            TRAIL_RUN_GRAPH_SAMPLE_COUNT,
        )
        : undefined;

    const elevationHistory = includeTrailHistory
        ? getInterpolatedElevationHistory(
            telemetryFrames,
            videoTimeSec,
            safeSyncOffsetSeconds,
            TRAIL_RUN_GRAPH_LOOKBACK_SECONDS,
            TRAIL_RUN_GRAPH_SAMPLE_COUNT,
        )
        : undefined;

    drawVideoFrameWithRotation(ctx, frame, videoMeta.width, videoMeta.height, videoRotation);
    if (telemetry) {
        await renderOverlay(ctx, telemetry, videoMeta.width, videoMeta.height, config, {
            hrHistory,
            elevationHistory,
            ghostRoute: config.layoutMode === 'ghost-run' ? getGhostRunRoute(telemetryFrames) : undefined,
            destinationHasBaseFrame: true,
        });
    }

    const newFrame = new VideoFrame(canvas, {
        timestamp: frame.timestamp,
        duration: frame.duration ?? undefined,
    });
    frame.close();

    const forceKeyFrame = encodedFrameCount === 0 || (gopFrames > 0 && encodedFrameCount % gopFrames === 0);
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
