import { ProcessingError } from '../../core/errors';
import { VideoProcessor, type VideoProcessorOptions } from '../videoProcessor';
import type {
    VideoProcessorWorkerRequest,
    VideoProcessorWorkerResponse,
} from './videoProcessorWorker';

export interface VideoProcessingRunner {
    process(): Promise<Blob>;
    cancel(): void;
    pause(): void;
    resume(): void;
}

export interface WorkerLike {
    onmessage: ((event: MessageEvent) => void) | null;
    onerror: ((event: ErrorEvent) => void) | null;
    postMessage(message: unknown): void;
    terminate(): void;
}

export interface WorkerRunnerDeps {
    createWorker?: () => WorkerLike;
    createFallbackProcessor?: (options: VideoProcessorOptions) => VideoProcessingRunner;
}

export function canUseVideoProcessingWorker(
    env: { Worker?: unknown; OffscreenCanvas?: unknown } = globalThis,
): boolean {
    return typeof env.Worker === 'function' && typeof env.OffscreenCanvas === 'function';
}

function defaultCreateWorker(): WorkerLike {
    return new Worker(new URL('./videoProcessorWorker.ts', import.meta.url), {
        type: 'module',
    });
}

function defaultCreateFallback(options: VideoProcessorOptions): VideoProcessingRunner {
    return new VideoProcessor(options);
}

function clonePlainData<T>(value: T): T {
    if (value === undefined || value === null) return value;
    return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Runs VideoProcessor inside a Dedicated Web Worker to keep the UI main thread
 * responsive and enable iOS Safari OPFS SyncAccessHandle streaming.
 * Automatically falls back to in-thread execution if Worker initialization fails.
 */
export class WorkerVideoProcessor implements VideoProcessingRunner {
    private readonly options: VideoProcessorOptions;
    private readonly createWorker: () => WorkerLike;
    private readonly createFallbackProcessor: (options: VideoProcessorOptions) => VideoProcessingRunner;
    private worker: WorkerLike | null = null;
    private fallbackProcessor: VideoProcessingRunner | null = null;
    private rejectActive: ((error: Error) => void) | null = null;
    private cancelled = false;

    constructor(options: VideoProcessorOptions, deps: WorkerRunnerDeps = {}) {
        this.options = options;
        this.createWorker = deps.createWorker ?? defaultCreateWorker;
        this.createFallbackProcessor = deps.createFallbackProcessor ?? defaultCreateFallback;
    }

    async process(): Promise<Blob> {
        if (this.cancelled) {
            throw new ProcessingError('Processing was cancelled by the user');
        }

        let worker: WorkerLike;
        try {
            worker = this.createWorker();
        } catch (error) {
            console.warn('[WorkerVideoProcessor] Worker unavailable, falling back to main thread:', error);
            return this.runFallback();
        }

        this.worker = worker;

        return new Promise<Blob>((resolve, reject) => {
            this.rejectActive = reject;
            let hasStarted = false;

            const cleanup = (): void => {
                this.rejectActive = null;
                if (this.worker === worker) {
                    this.worker = null;
                }
                worker.onmessage = null;
                worker.onerror = null;
                worker.terminate();
            };

            const fallbackToMainThread = (reason: unknown): void => {
                cleanup();
                console.warn('[WorkerVideoProcessor] Falling back to main thread:', reason);
                void this.runFallback().then(resolve, reject);
            };

            worker.onmessage = (event: MessageEvent<VideoProcessorWorkerResponse>) => {
                const response = event.data;
                if (!response) return;

                if (response.type === 'progress') {
                    hasStarted = true;
                    this.options.onProgress?.(response.progress);
                    return;
                }

                if (response.type === 'profile') {
                    this.options.onProfile?.(response.profile);
                    return;
                }

                if (response.type === 'unsupported') {
                    fallbackToMainThread('WebCodecs unavailable in worker');
                    return;
                }

                if (response.type === 'complete') {
                    cleanup();
                    resolve(response.blob);
                    return;
                }

                if (response.type === 'error') {
                    cleanup();
                    reject(new ProcessingError(response.message));
                }
            };

            worker.onerror = (event: ErrorEvent) => {
                if (!hasStarted && !this.cancelled) {
                    fallbackToMainThread(event.message || 'Worker failed to start');
                    return;
                }
                cleanup();
                reject(new ProcessingError(event.message || 'Video processing worker crashed'));
            };

            const startRequest: VideoProcessorWorkerRequest = {
                type: 'start',
                payload: {
                    videoFile: this.options.videoFile,
                    videoMeta: clonePlainData(this.options.videoMeta),
                    telemetryFrames: clonePlainData(this.options.telemetryFrames),
                    syncOffsetSeconds: this.options.syncOffsetSeconds,
                    overlayConfig: clonePlainData(this.options.overlayConfig),
                    useFfmpegMux: this.options.useFfmpegMux,
                },
            };

            try {
                worker.postMessage(startRequest);
            } catch (error) {
                fallbackToMainThread(error);
            }
        });
    }

    cancel(): void {
        this.cancelled = true;
        if (this.fallbackProcessor) {
            this.fallbackProcessor.cancel();
            return;
        }
        if (this.worker) {
            try {
                this.worker.postMessage({ type: 'cancel' } satisfies VideoProcessorWorkerRequest);
            } catch {
                // ignore postMessage failure on terminating worker
            }
            const reject = this.rejectActive;
            this.rejectActive = null;
            this.worker.onmessage = null;
            this.worker.onerror = null;
            this.worker.terminate();
            this.worker = null;
            reject?.(new ProcessingError('Processing was cancelled by the user'));
        }
    }

    pause(): void {
        if (this.fallbackProcessor) {
            this.fallbackProcessor.pause();
            return;
        }
        this.worker?.postMessage({ type: 'pause' } satisfies VideoProcessorWorkerRequest);
    }

    resume(): void {
        if (this.fallbackProcessor) {
            this.fallbackProcessor.resume();
            return;
        }
        this.worker?.postMessage({ type: 'resume' } satisfies VideoProcessorWorkerRequest);
    }

    private async runFallback(): Promise<Blob> {
        const processor = this.createFallbackProcessor(this.options);
        this.fallbackProcessor = processor;
        try {
            return await processor.process();
        } finally {
            this.fallbackProcessor = null;
        }
    }
}
