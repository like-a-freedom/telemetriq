import { describe, it, expect, vi } from 'vitest';
import {
    WorkerVideoProcessor,
    canUseVideoProcessingWorker,
    type WorkerLike,
} from '../modules/videoProcessing/workerRunner';
import type { VideoMeta, ProcessingProgress, VideoProcessingProfile } from '../core/types';
import type { VideoProcessorOptions } from '../modules/videoProcessor';

class MockWorker implements WorkerLike {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    postedMessages: unknown[] = [];
    terminated = false;

    postMessage(message: unknown): void {
        this.postedMessages.push(message);
    }

    terminate(): void {
        this.terminated = true;
    }

    emitMessage(data: unknown): void {
        this.onmessage?.({ data } as MessageEvent);
    }
}

const sampleMeta: VideoMeta = {
    width: 1920,
    height: 1080,
    fps: 30,
    duration: 10,
    codec: 'avc1.640028',
    fileName: 'run.mp4',
    fileSize: 5_000_000,
};

function makeOptions(overrides: Partial<VideoProcessorOptions> = {}): VideoProcessorOptions {
    return {
        videoFile: new File([new Uint8Array([1, 2, 3])], 'run.mp4', { type: 'video/mp4' }),
        videoMeta: sampleMeta,
        telemetryFrames: [],
        syncOffsetSeconds: 0,
        ...overrides,
    };
}

describe('WorkerVideoProcessor', () => {
    it('detects worker support based on Worker and OffscreenCanvas availability', () => {
        expect(canUseVideoProcessingWorker({ Worker: class {}, OffscreenCanvas: class {} })).toBe(true);
        expect(canUseVideoProcessingWorker({ Worker: undefined, OffscreenCanvas: class {} })).toBe(false);
        expect(canUseVideoProcessingWorker({ Worker: class {}, OffscreenCanvas: undefined })).toBe(false);
    });

    it('runs processing in a worker, forwards progress/profile/control messages, and terminates on completion', async () => {
        const worker = new MockWorker();
        const onProgress = vi.fn<(p: ProcessingProgress) => void>();
        const onProfile = vi.fn<(p: VideoProcessingProfile) => void>();

        const runner = new WorkerVideoProcessor(
            makeOptions({ onProgress, onProfile }),
            { createWorker: () => worker },
        );

        const resultPromise = runner.process();

        expect(worker.postedMessages).toHaveLength(1);
        expect(worker.postedMessages[0]).toMatchObject({ type: 'start' });

        runner.pause();
        runner.resume();
        expect(worker.postedMessages[1]).toEqual({ type: 'pause' });
        expect(worker.postedMessages[2]).toEqual({ type: 'resume' });

        const progressUpdate: ProcessingProgress = {
            phase: 'processing',
            percent: 50,
            framesProcessed: 150,
            totalFrames: 300,
        };
        worker.emitMessage({ type: 'progress', progress: progressUpdate });
        expect(onProgress).toHaveBeenCalledWith(progressUpdate);

        const profileUpdate = {
            totalDurationMs: 1000,
            processedFrames: 300,
            usedStreamingMux: true,
            fallbackTranscodes: 0,
            phases: {},
        } as unknown as VideoProcessingProfile;
        worker.emitMessage({ type: 'profile', profile: profileUpdate });
        expect(onProfile).toHaveBeenCalledWith(profileUpdate);

        const expectedBlob = new Blob([new Uint8Array([9, 8, 7])], { type: 'video/mp4' });
        worker.emitMessage({ type: 'complete', blob: expectedBlob });

        const result = await resultPromise;
        expect(result).toBe(expectedBlob);
        expect(worker.terminated).toBe(true);
    });

    it('falls back to in-thread processor when worker creation throws', async () => {
        const fallbackBlob = new Blob([new Uint8Array([4, 5])], { type: 'video/mp4' });
        const fallbackProcess = vi.fn().mockResolvedValue(fallbackBlob);

        const runner = new WorkerVideoProcessor(
            makeOptions(),
            {
                createWorker: () => {
                    throw new Error('Workers blocked by CSP');
                },
                createFallbackProcessor: () => ({
                    process: fallbackProcess,
                    cancel: vi.fn(),
                    pause: vi.fn(),
                    resume: vi.fn(),
                }),
            },
        );

        const result = await runner.process();
        expect(result).toBe(fallbackBlob);
        expect(fallbackProcess).toHaveBeenCalledTimes(1);
    });

    it('rejects and terminates the worker when cancelled', async () => {
        const worker = new MockWorker();
        const runner = new WorkerVideoProcessor(
            makeOptions(),
            { createWorker: () => worker },
        );

        const resultPromise = runner.process();
        runner.cancel();

        await expect(resultPromise).rejects.toThrow(/cancelled/i);
        expect(worker.terminated).toBe(true);
    });

    it('unwraps reactive Proxy objects so start payload is structured-cloneable', async () => {
        const worker = new MockWorker();
        const originalPost = worker.postMessage.bind(worker);
        worker.postMessage = (message: unknown) => {
            // Simulate browser structured clone check (throws DataCloneError on Proxy)
            const msg = message as { type: string; payload?: Record<string, unknown> };
            if (msg.type === 'start' && msg.payload) {
                const { videoFile: _file, ...rest } = msg.payload;
                structuredClone(rest);
            }
            originalPost(message);
        };

        const proxiedMeta = new Proxy(sampleMeta, {});
        const proxiedConfig = new Proxy({ templateId: 'horizon' } as any, {});
        const proxiedFrames = new Proxy([{ timeOffset: 0, distanceKm: 0, elapsedTime: '00:00:00', movingTimeSeconds: 0 }], {});

        const runner = new WorkerVideoProcessor(
            makeOptions({
                videoMeta: proxiedMeta,
                overlayConfig: proxiedConfig,
                telemetryFrames: proxiedFrames,
            }),
            { createWorker: () => worker },
        );

        const resultPromise = runner.process();
        const expectedBlob = new Blob([new Uint8Array([1])], { type: 'video/mp4' });
        worker.emitMessage({ type: 'complete', blob: expectedBlob });

        await expect(resultPromise).resolves.toBe(expectedBlob);
    });

    it('falls back to main-thread processor if worker reports unsupported or crashes before start', async () => {
        const fallbackBlob = new Blob([new Uint8Array([7])], { type: 'video/mp4' });
        const fallbackProcess = vi.fn().mockResolvedValue(fallbackBlob);
        const worker = new MockWorker();

        const runner = new WorkerVideoProcessor(
            makeOptions(),
            {
                createWorker: () => worker,
                createFallbackProcessor: () => ({
                    process: fallbackProcess,
                    cancel: vi.fn(),
                    pause: vi.fn(),
                    resume: vi.fn(),
                }),
            },
        );

        const resultPromise = runner.process();
        worker.emitMessage({ type: 'unsupported' });

        await expect(resultPromise).resolves.toBe(fallbackBlob);
        expect(worker.terminated).toBe(true);
        expect(fallbackProcess).toHaveBeenCalledTimes(1);
    });
});
