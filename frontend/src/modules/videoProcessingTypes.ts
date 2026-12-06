/**
 * Type definitions for video processing pipeline components.
 */

export type Mp4Sample = {
    data: ArrayBuffer;
    duration: number;
    dts: number;
    cts: number;
    timescale: number;
    is_rap: boolean;
};

export type DemuxedMedia = {
    videoTrack: {
        id: number;
        codec: string;
        codecName: string;
        rotation?: 0 | 90 | 180 | 270;
        description?: AllowSharedBufferSource;
        timescale: number;
        decoderConfig?: VideoDecoderConfig;
    };
    audioTrack?: {
        id: number;
        codec: string;
        codecName: string;
        timescale: number;
        audio?: { channel_count?: number; sample_rate?: number };
        decoderConfig?: AudioDecoderConfig;
    };
    videoSamples: Mp4Sample[];
    audioSamples: Mp4Sample[];
};

export type StreamingMuxSession = {
    enqueueVideoChunk: (chunk: EncodedVideoChunk, decoderConfig?: VideoDecoderConfig) => void;
    flushVideoQueue: () => Promise<void>;
    finalize: (
        audioSamples: Mp4Sample[],
        audioDecoderConfig?: AudioDecoderConfig,
        onProgress?: (percent: number) => void,
    ) => Promise<Blob>;
    opfsAvailable: boolean;
};

export type VideoEncodeMeta = {
    width: number;
    height: number;
};

export interface CodecQueues {
    decoder: VideoDecoder;
    encoder: VideoEncoder;
}

export const CODEC_QUEUE_HIGH_WATERMARK = 24;
const CODEC_DEQUEUE_SAFETY_POLL_MS = 25;

export interface InFlightSlotGate {
    readonly count: number;
    acquire(): void;
    release(): void;
    waitForAvailableSlot(signal?: AbortSignal): Promise<void>;
}

export function createInFlightSlotGate(maxInFlight: number): InFlightSlotGate {
    const limit = Math.max(1, maxInFlight);
    let inFlight = 0;
    let waiter: (() => void) | null = null;

    const notifyIfAvailable = (): void => {
        if (inFlight < limit && waiter) {
            const resolve = waiter;
            waiter = null;
            resolve();
        }
    };

    return {
        get count(): number {
            return inFlight;
        },
        acquire(): void {
            inFlight += 1;
        },
        release(): void {
            inFlight = Math.max(0, inFlight - 1);
            notifyIfAvailable();
        },
        waitForAvailableSlot(signal?: AbortSignal): Promise<void> {
            if (inFlight < limit || signal?.aborted) {
                return Promise.resolve();
            }

            return new Promise<void>((resolve) => {
                const onAbort = (): void => {
                    if (waiter === finish) {
                        waiter = null;
                    }
                    resolve();
                };

                const finish = (): void => {
                    signal?.removeEventListener('abort', onAbort);
                    resolve();
                };

                waiter = finish;
                signal?.addEventListener('abort', onAbort, { once: true });
            });
        },
    };
}

export function isCodecQueuePressureHigh(
    decoder: VideoDecoder,
    encoder: VideoEncoder,
    highWatermark = CODEC_QUEUE_HIGH_WATERMARK,
): boolean {
    return decoder.decodeQueueSize > highWatermark
        || encoder.encodeQueueSize > highWatermark;
}

function supportsDequeueEvents(codec: unknown): codec is EventTarget {
    return typeof codec === 'object'
        && codec !== null
        && typeof (codec as EventTarget).addEventListener === 'function'
        && typeof (codec as EventTarget).removeEventListener === 'function';
}

function waitForNextCodecDequeue(
    decoder: VideoDecoder,
    encoder: VideoEncoder,
    signal: AbortSignal,
): Promise<void> {
    if (!supportsDequeueEvents(decoder) && !supportsDequeueEvents(encoder)) {
        return new Promise<void>((resolve) => setTimeout(resolve, 0));
    }

    return new Promise<void>((resolve) => {
        let settled = false;
        let timerId: ReturnType<typeof setTimeout> | null = null;

        const cleanup = (): void => {
            if (settled) return;
            settled = true;
            if (timerId !== null) {
                clearTimeout(timerId);
                timerId = null;
            }
            if (supportsDequeueEvents(decoder)) {
                decoder.removeEventListener('dequeue', cleanup);
            }
            if (supportsDequeueEvents(encoder)) {
                encoder.removeEventListener('dequeue', cleanup);
            }
            signal.removeEventListener('abort', cleanup);
            resolve();
        };

        if (supportsDequeueEvents(decoder)) {
            decoder.addEventListener('dequeue', cleanup);
        }
        if (supportsDequeueEvents(encoder)) {
            encoder.addEventListener('dequeue', cleanup);
        }
        signal.addEventListener('abort', cleanup, { once: true });
        timerId = setTimeout(cleanup, CODEC_DEQUEUE_SAFETY_POLL_MS);
    });
}

export async function waitForCodecQueues(
    decoder: VideoDecoder,
    encoder: VideoEncoder,
    signal: AbortSignal,
    highWatermark = CODEC_QUEUE_HIGH_WATERMARK,
): Promise<void> {
    while (!signal.aborted && isCodecQueuePressureHigh(decoder, encoder, highWatermark)) {
        await waitForNextCodecDequeue(decoder, encoder, signal);
    }
}
