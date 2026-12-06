import { VideoProcessor, type VideoProcessorOptions } from '../videoProcessor';
import type {
    ExtendedOverlayConfig,
    ProcessingProgress,
    TelemetryFrame,
    VideoMeta,
    VideoProcessingProfile,
} from '../../core/types';

export type WorkerStartPayload = {
    videoFile: File;
    videoMeta: VideoMeta;
    telemetryFrames: TelemetryFrame[];
    syncOffsetSeconds: number;
    overlayConfig?: ExtendedOverlayConfig;
    useFfmpegMux?: boolean;
};

export type VideoProcessorWorkerRequest =
    | { type: 'start'; payload: WorkerStartPayload }
    | { type: 'pause' }
    | { type: 'resume' }
    | { type: 'cancel' };

export type VideoProcessorWorkerResponse =
    | { type: 'progress'; progress: ProcessingProgress }
    | { type: 'profile'; profile: VideoProcessingProfile }
    | { type: 'complete'; blob: Blob }
    | { type: 'unsupported' }
    | { type: 'error'; message: string };

let activeProcessor: VideoProcessor | null = null;

function postResponse(message: VideoProcessorWorkerResponse): void {
    self.postMessage(message);
}

self.onmessage = async (event: MessageEvent<VideoProcessorWorkerRequest>) => {
    const request = event.data;

    if (request.type === 'pause') {
        activeProcessor?.pause();
        return;
    }

    if (request.type === 'resume') {
        activeProcessor?.resume();
        return;
    }

    if (request.type === 'cancel') {
        activeProcessor?.cancel();
        return;
    }

    if (request.type === 'start') {
        if (typeof VideoDecoder === 'undefined' || typeof VideoEncoder === 'undefined') {
            postResponse({ type: 'unsupported' });
            return;
        }

        const options: VideoProcessorOptions = {
            ...request.payload,
            onProgress: (progress) => postResponse({ type: 'progress', progress }),
            onProfile: (profile) => postResponse({ type: 'profile', profile }),
        };

        activeProcessor = new VideoProcessor(options);

        try {
            const blob = await activeProcessor.process();
            postResponse({ type: 'complete', blob });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            postResponse({ type: 'error', message });
        } finally {
            activeProcessor = null;
        }
    }
};
