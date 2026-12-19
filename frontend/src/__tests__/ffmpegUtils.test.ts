/**
 * Unit tests for ffmpeg utilities with dependency injection boundaries.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
    probeFfmpegCore,
    loadFfmpegCore,
    remuxWithFfmpeg,
    transcodeWithForcedKeyframes,
} from '../modules/ffmpegUtils';

function createHeaders(map: Record<string, string>) {
    return {
        get(key: string) {
            return map[key.toLowerCase()] ?? null;
        },
    };
}

function createFfmpegMock() {
    return {
        on: vi.fn(),
        terminate: vi.fn(),
        load: vi.fn(),
        writeFile: vi.fn(),
        exec: vi.fn(),
        readFile: vi.fn(),
    };
}

describe('ffmpeg-utils', () => {
    let consoleWarnSpy: ReturnType<typeof vi.spyOn>;
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => { });
        consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => { });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        consoleWarnSpy.mockRestore();
        consoleErrorSpy.mockRestore();
    });

    it.each([false, true])('uses local threaded transcoding and recovers from load failure (%s)', async (fail) => {
        vi.stubGlobal('crossOriginIsolated', true);
        vi.stubGlobal('navigator', { hardwareConcurrency: 8 });
        const ffmpeg = createFfmpegMock();
        if (fail) ffmpeg.load.mockRejectedValueOnce(new Error('worker blocked'));
        ffmpeg.readFile.mockResolvedValue(new Uint8Array([1]));
        await transcodeWithForcedKeyframes(new File(['x'], 'clip.mp4'), { fps: 30, duration: 1 },
            { gopSize: 30 }, {
                ffmpegFactory: () => ffmpeg as any,
                coreDeps: { fetchFn: vi.fn().mockRejectedValue(new Error()), toBlobUrlFn: vi.fn().mockResolvedValue('blob:core') },
            });
        expect(ffmpeg.load.mock.calls[0]![0]).toHaveProperty('workerURL');
        expect(ffmpeg.load).toHaveBeenCalledTimes(fail ? 2 : 1);
        expect(ffmpeg.exec.mock.calls[0]![0].includes('-threads')).toBe(!fail);
        expect(ffmpeg.exec.mock.calls[0]![0].includes('zerolatency')).toBe(fail);
        expect(ffmpeg.exec.mock.calls[0]![0]).toEqual(expect.arrayContaining(['-vsync', '0', '-enc_time_base', '-1']));
        expect(ffmpeg.terminate).toHaveBeenCalledTimes(fail ? 2 : 1);
    });

    it('probeFfmpegCore should collect diagnostics on success', async () => {
        const fetchFn = vi.fn()
            .mockResolvedValueOnce({
                status: 200,
                statusText: 'OK',
                headers: createHeaders({
                    'content-type': 'text/javascript',
                    'access-control-allow-origin': '*',
                }),
            })
            .mockResolvedValueOnce({
                status: 200,
                statusText: 'OK',
                headers: createHeaders({
                    'content-type': 'application/wasm',
                }),
            });

        const diagnostics = await probeFfmpegCore('https://cdn.example', fetchFn as unknown as typeof fetch);

        expect(diagnostics.some((line) => line.includes('ffmpeg-core.js -> 200 OK'))).toBe(true);
        expect(diagnostics.some((line) => line.includes('ffmpeg-core.wasm -> 200 OK'))).toBe(true);
    });

    it('probeFfmpegCore should handle fetch errors', async () => {
        const fetchFn = vi.fn().mockRejectedValue(new Error('network down'));

        const diagnostics = await probeFfmpegCore('https://cdn.example', fetchFn as unknown as typeof fetch);

        expect(diagnostics.some((line) => line.includes('probe failed'))).toBe(true);
        expect(diagnostics.some((line) => line.includes('wasm probe failed'))).toBe(true);
    });

    it('loadFfmpegCore should succeed with injected blob URL loader', async () => {
        const ffmpeg = createFfmpegMock();
        ffmpeg.load.mockResolvedValue(undefined);

        const fetchFn = vi.fn().mockResolvedValue({
            status: 200,
            statusText: 'OK',
            headers: createHeaders({
                'content-type': 'application/octet-stream',
                'access-control-allow-origin': '*',
            }),
        });

        const toBlobUrlFn = vi.fn()
            .mockResolvedValueOnce('blob:core')
            .mockResolvedValueOnce('blob:wasm');

        const error = await loadFfmpegCore(ffmpeg as unknown as any, ['https://cdn.example'], {
            fetchFn: fetchFn as unknown as typeof fetch,
            toBlobUrlFn: toBlobUrlFn as unknown as typeof import('@ffmpeg/util').toBlobURL,
        });

        expect(error).toBeUndefined();
        expect(ffmpeg.load).toHaveBeenCalled();
        expect(toBlobUrlFn).toHaveBeenCalledTimes(2);
    });

    it('loadFfmpegCore should return Error when all candidates fail', async () => {
        const ffmpeg = createFfmpegMock();
        ffmpeg.load.mockRejectedValue(new Error('cannot load'));

        const fetchFn = vi.fn().mockRejectedValue(new Error('offline'));
        const toBlobUrlFn = vi.fn().mockRejectedValue(new Error('blob fail'));

        const error = await loadFfmpegCore(ffmpeg as unknown as any, ['https://cdn.example'], {
            fetchFn: fetchFn as unknown as typeof fetch,
            toBlobUrlFn: toBlobUrlFn as unknown as typeof import('@ffmpeg/util').toBlobURL,
        });

        expect(error).toBeInstanceOf(Error);
        expect(error?.message).toContain('Failed to load ffmpeg core');
    });

    it('remuxWithFfmpeg should produce mp4 blob', async () => {
        const ffmpeg = createFfmpegMock();
        ffmpeg.load.mockResolvedValue(undefined);
        ffmpeg.writeFile.mockResolvedValue(undefined);
        ffmpeg.exec.mockResolvedValue(undefined);
        ffmpeg.readFile.mockResolvedValue(new Uint8Array([1, 2, 3]));

        const inputBlob = new Blob([new Uint8Array([9, 9, 9])], { type: 'video/mp4' });

        const result = await remuxWithFfmpeg(inputBlob, {
            ffmpegFactory: () => ffmpeg as unknown as any,
            coreDeps: {
                fetchFn: vi.fn().mockResolvedValue({
                    status: 200,
                    statusText: 'OK',
                    headers: createHeaders({
                        'content-type': 'application/octet-stream',
                        'access-control-allow-origin': '*',
                    }),
                }) as unknown as typeof fetch,
                toBlobUrlFn: vi.fn()
                    .mockResolvedValueOnce('blob:core')
                    .mockResolvedValueOnce('blob:wasm') as unknown as typeof import('@ffmpeg/util').toBlobURL,
            },
        });

        expect(result.type).toBe('video/mp4');
        expect(ffmpeg.exec).toHaveBeenCalledWith(['-i', 'input.mp4', '-c', 'copy', '-map_metadata', '-1', 'output.mp4']);
        expect(ffmpeg.terminate).toHaveBeenCalledTimes(1);
    });

    it('remuxWithFfmpeg terminates and throws on non-zero exit status', async () => {
        const ffmpeg = createFfmpegMock();
        ffmpeg.load.mockResolvedValue(undefined);
        ffmpeg.writeFile.mockResolvedValue(undefined);
        ffmpeg.exec.mockResolvedValue(1);

        await expect(remuxWithFfmpeg(new Blob([new Uint8Array([1])], { type: 'video/mp4' }), {
            ffmpegFactory: () => ffmpeg as unknown as any,
            coreDeps: {
                fetchFn: vi.fn().mockRejectedValue(new Error()),
                toBlobUrlFn: vi.fn().mockResolvedValue('blob:core'),
            },
        })).rejects.toThrow(/status 1/);
        expect(ffmpeg.terminate).toHaveBeenCalledTimes(1);
    });

    it('skips threaded transcode when hardwareConcurrency is missing or 1', async () => {
        vi.stubGlobal('crossOriginIsolated', true);
        vi.stubGlobal('navigator', {});
        const ffmpeg = createFfmpegMock();
        ffmpeg.readFile.mockResolvedValue(new Uint8Array([1]));

        await transcodeWithForcedKeyframes(new File(['x'], 'clip.mp4'), { fps: 30, duration: 1 },
            { gopSize: 30 }, {
                ffmpegFactory: () => ffmpeg as any,
                coreDeps: { fetchFn: vi.fn().mockRejectedValue(new Error()), toBlobUrlFn: vi.fn().mockResolvedValue('blob:core') },
            });
        expect(ffmpeg.load).toHaveBeenCalledTimes(1);
        expect(ffmpeg.load.mock.calls[0]![0]).not.toHaveProperty('workerURL');
        expect(ffmpeg.terminate).toHaveBeenCalledTimes(1);
    });

    it('transcodeWithForcedKeyframes should retry with audio re-encode', async () => {
        const ffmpeg = createFfmpegMock();
        ffmpeg.load.mockResolvedValue(undefined);
        ffmpeg.writeFile.mockResolvedValue(undefined);
        ffmpeg.exec
            .mockRejectedValueOnce(new Error('audio copy failed'))
            .mockResolvedValueOnce(undefined);
        ffmpeg.readFile.mockResolvedValue(new Uint8Array([5, 6, 7]));

        const file = new File([new Uint8Array([1, 2])], 'clip.mp4', { type: 'video/mp4' });

        const output = await transcodeWithForcedKeyframes(
            file,
            { fps: 30, duration: 10 },
            { gopSize: 30 },
            {
                ffmpegFactory: () => ffmpeg as unknown as any,
                coreDeps: {
                    fetchFn: vi.fn().mockResolvedValue({
                        status: 200,
                        statusText: 'OK',
                        headers: createHeaders({
                            'content-type': 'application/octet-stream',
                            'access-control-allow-origin': '*',
                        }),
                    }) as unknown as typeof fetch,
                    toBlobUrlFn: vi.fn()
                        .mockResolvedValueOnce('blob:core')
                        .mockResolvedValueOnce('blob:wasm') as unknown as typeof import('@ffmpeg/util').toBlobURL,
                },
            },
        );

        expect(output.name.endsWith('.keyframes.mp4')).toBe(true);
        expect(ffmpeg.exec).toHaveBeenCalledTimes(2);
    });

    it('remuxWithFfmpeg should throw when core loading fails', async () => {
        const ffmpeg = createFfmpegMock();
        ffmpeg.load.mockRejectedValue(new Error('load failed'));

        const inputBlob = new Blob([new Uint8Array([1])], { type: 'video/mp4' });

        await expect(remuxWithFfmpeg(inputBlob, {
            ffmpegFactory: () => ffmpeg as unknown as any,
            coreDeps: {
                fetchFn: vi.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch,
                toBlobUrlFn: vi.fn().mockRejectedValue(new Error('blob fail')) as unknown as typeof import('@ffmpeg/util').toBlobURL,
            },
        })).rejects.toBeInstanceOf(Error);
    });

    it('transcodeWithForcedKeyframes should throw ProcessingError when both attempts fail', async () => {
        const ffmpeg = createFfmpegMock();
        ffmpeg.load.mockResolvedValue(undefined);
        ffmpeg.writeFile.mockResolvedValue(undefined);
        ffmpeg.exec
            .mockRejectedValueOnce(new Error('audio copy failed'))
            .mockRejectedValueOnce(new Error('audio aac failed'));

        const progressCb = vi.fn();
        const file = new File([new Uint8Array([1, 2])], 'clip.mp4', { type: 'video/mp4' });

        await expect(transcodeWithForcedKeyframes(
            file,
            { fps: 30, duration: 10 },
            { gopSize: 30, onProgress: progressCb },
            {
                ffmpegFactory: () => ffmpeg as unknown as any,
                coreDeps: {
                    fetchFn: vi.fn().mockResolvedValue({
                        status: 200,
                        statusText: 'OK',
                        headers: createHeaders({
                            'content-type': 'application/octet-stream',
                            'access-control-allow-origin': '*',
                        }),
                    }) as unknown as typeof fetch,
                    toBlobUrlFn: vi.fn()
                        .mockResolvedValueOnce('blob:core')
                        .mockResolvedValueOnce('blob:wasm') as unknown as typeof import('@ffmpeg/util').toBlobURL,
                },
            },
        )).rejects.toBeInstanceOf(Error);
    });
});
