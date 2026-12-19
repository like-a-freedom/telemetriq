/**
 * FFmpeg utilities for video transcoding and remuxing.
 * Extracted from video-processor for SRP compliance.
 */

import coreURL from '@ffmpeg/core-mt?url';
import wasmURL from '@ffmpeg/core-mt/wasm?url';
import threadScript from '@ffmpeg/core-mt/worker?raw';
import { FFmpeg } from '@ffmpeg/ffmpeg';
import { toBlobURL } from '@ffmpeg/util';
import { ProcessingError } from '../core/errors';

type FfmpegFactory = () => FFmpeg;

type CoreDeps = {
    fetchFn?: typeof fetch;
    toBlobUrlFn?: typeof toBlobURL;
};

type RuntimeDeps = {
    ffmpegFactory?: FfmpegFactory;
    coreDeps?: CoreDeps;
};

/** Default CDN candidates for FFmpeg core */
const DEFAULT_CORE_CANDIDATES = [
    'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm',
    'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm',
];

/** Local vendor path for FFmpeg core */
const LOCAL_VENDOR_PATH = `${import.meta.env.BASE_URL}vendor/ffmpeg`;

/**
 * Load FFmpeg core from multiple CDN candidates with fallbacks.
 * Returns undefined on success, Error on failure.
 */
export async function loadFfmpegCore(
    ffmpeg: FFmpeg,
    candidates: string[] = DEFAULT_CORE_CANDIDATES,
    deps: CoreDeps = {},
): Promise<Error | undefined> {
    const fetchFn = deps.fetchFn ?? fetch;
    const toBlobUrlFn = deps.toBlobUrlFn ?? toBlobURL;
    const attemptErrors: string[] = [];
    const augmentedCandidates = [LOCAL_VENDOR_PATH, ...candidates];

    for (const baseURL of augmentedCandidates) {
        const diagnostics = await probeFfmpegCore(baseURL, fetchFn);

        try {
            // Try direct URLs for remote CDNs only
            if (baseURL.startsWith('http')) {
                try {
                    await ffmpeg.load({
                        coreURL: `${baseURL}/ffmpeg-core.js`,
                        wasmURL: `${baseURL}/ffmpeg-core.wasm`,
                    });
                    return undefined;
                } catch {
                    // Fall through to blob URL approach
                }
            }

            // Fallback to blob URLs
            const coreUrl = await toBlobUrlFn(`${baseURL}/ffmpeg-core.js`, 'text/javascript');
            const wasmUrl = await toBlobUrlFn(`${baseURL}/ffmpeg-core.wasm`, 'application/wasm');
            await ffmpeg.load({ coreURL: coreUrl, wasmURL: wasmUrl });
            return undefined;
        } catch (err) {
            console.warn(`[ffmpeg core] failed to load from ${baseURL}`);
            if (diagnostics.length) {
                console.warn(`[ffmpeg core diagnostics] ${baseURL}\n` + diagnostics.join('\n'));
                attemptErrors.push(`[${baseURL}] diagnostics:\n${diagnostics.join('\n')}`);
            }
            attemptErrors.push(`[${baseURL}] error: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    return new Error('Failed to load ffmpeg core from all candidates: ' + attemptErrors.join('\n---\n'));
}

/**
 * Probe FFmpeg core URLs for diagnostics.
 */
export async function probeFfmpegCore(baseURL: string, fetchFn: typeof fetch = fetch): Promise<string[]> {
    const diagnostics: string[] = [];

    try {
        const probeResp = await fetchFn(`${baseURL}/ffmpeg-core.js`, { method: 'GET', mode: 'cors' });
        diagnostics.push(`ffmpeg-core.js -> ${probeResp.status} ${probeResp.statusText}`);
        diagnostics.push(`content-type: ${probeResp.headers.get('content-type')}`);
        diagnostics.push(`access-control-allow-origin: ${probeResp.headers.get('access-control-allow-origin')}`);
    } catch (probeErr) {
        diagnostics.push(`probe failed: ${probeErr instanceof Error ? probeErr.message : String(probeErr)}`);
    }

    try {
        const wasmProbe = await fetchFn(`${baseURL}/ffmpeg-core.wasm`, { method: 'GET', mode: 'cors' });
        diagnostics.push(`ffmpeg-core.wasm -> ${wasmProbe.status} ${wasmProbe.statusText}`);
        diagnostics.push(`wasm content-type: ${wasmProbe.headers.get('content-type')}`);
    } catch (probeErr) {
        diagnostics.push(`wasm probe failed: ${probeErr instanceof Error ? probeErr.message : String(probeErr)}`);
    }

    return diagnostics;
}

/**
 * Create and configure FFmpeg instance with logging.
 */
export function createFfmpegInstance(factory: FfmpegFactory = () => new FFmpeg()): FFmpeg {
    const ffmpeg = factory();

    return ffmpeg;
}

/**
 * Remux a video file through FFmpeg (strips problematic metadata).
 */
export async function remuxWithFfmpeg(inputBlob: Blob, deps: RuntimeDeps = {}): Promise<Blob> {
    const ffmpeg = createFfmpegInstance(deps.ffmpegFactory);
    try {
        const loadError = await loadFfmpegCore(ffmpeg, DEFAULT_CORE_CANDIDATES, deps.coreDeps);
        if (loadError) throw loadError;

        const inputData = new Uint8Array(await inputBlob.arrayBuffer());
        await ffmpeg.writeFile('input.mp4', inputData);

        // -map_metadata -1 strips metadata and rewrites container atoms
        const status = await ffmpeg.exec(['-i', 'input.mp4', '-c', 'copy', '-map_metadata', '-1', 'output.mp4']);
        if (status) throw new ProcessingError(`FFmpeg remux exited with status ${status}`);

        const output = await ffmpeg.readFile('output.mp4');
        const outputData = output instanceof Uint8Array
            ? output
            : new Uint8Array(output as unknown as ArrayBuffer);

        return new Blob([outputData.slice().buffer], { type: 'video/mp4' });
    } finally {
        ffmpeg.terminate();
    }
}

/** Transcode options for FFmpeg */
export interface TranscodeOptions {
    gopSize: number;
    onProgress?: (percent: number, time: number) => void;
}

/**
 * Transcode video with forced keyframes for compatibility.
 */
export async function transcodeWithForcedKeyframes(
    file: File,
    _meta: { fps: number; duration: number },
    options: TranscodeOptions,
    deps: RuntimeDeps = {},
): Promise<File> {
    const concurrency = globalThis.navigator?.hardwareConcurrency ?? 0;
    if (globalThis.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined' && concurrency >= 2) {
        const ffmpeg = createFfmpegInstance(deps.ffmpegFactory);
        // Emscripten starts classic workers. Vite's dev transform would inject ESM imports.
        const workerURL = URL.createObjectURL(new Blob([threadScript], { type: 'text/javascript' }));
        try {
            const baseHref = globalThis.location?.href ?? 'http://localhost/';
            const absolute = (url: string) => new URL(url, baseHref).href;
            await ffmpeg.load({ coreURL: absolute(coreURL), wasmURL: absolute(wasmURL), workerURL });
            const count = Math.min(4, concurrency);
            return await runWithKeyframes(ffmpeg, file, options, ['-threads', String(count)]);
        } catch (error) {
            console.warn('[ffmpeg] Threaded transcode failed, retrying single-threaded', error);
        } finally {
            ffmpeg.terminate();
            URL.revokeObjectURL(workerURL);
        }
    }

    const ffmpeg = createFfmpegInstance(deps.ffmpegFactory);
    try {
        const loadError = await loadFfmpegCore(ffmpeg, DEFAULT_CORE_CANDIDATES, deps.coreDeps);
        if (loadError) throw loadError;
        return await runWithKeyframes(ffmpeg, file, options, []);
    } finally {
        ffmpeg.terminate();
    }
}

async function runWithKeyframes(
    ffmpeg: FFmpeg, file: File, { gopSize, onProgress }: TranscodeOptions, threads: string[],
): Promise<File> {
    const logBuffer: string[] = [];
    const attemptLogs: string[] = [];

    ffmpeg.on('log', ({ message }) => {
        logBuffer.push(message);
        if (logBuffer.length > 50) logBuffer.shift();
    });

    ffmpeg.on('progress', ({ progress, time }) => {
        const percent = Number.isFinite(progress) ? Math.round(progress * 100) : 0;
        onProgress?.(percent, time);
    });

    const inputData = new Uint8Array(await file.arrayBuffer());
    await ffmpeg.writeFile('input.mp4', inputData);

    const forceKeyframesExpr = 'expr:gte(t,n_forced*1)';
    const x264Params = `keyint=${gopSize}:min-keyint=${gopSize}:scenecut=0:open-gop=0`;
    const baseArgs = [
        ...threads, '-i', 'input.mp4',
        ...threads,
        // Preserve presentation times on variable-rate sources such as iPhone MOV.
        '-vsync', '0', '-enc_time_base', '-1',
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-crf', '23',
        // zerolatency enables sliced threads, which trap in core-mt 0.12.10.
        ...(threads.length ? [] : ['-tune', 'zerolatency']),
        '-pix_fmt', 'yuv420p',
        '-g', `${gopSize}`,
        '-keyint_min', `${gopSize}`,
        '-sc_threshold', '0',
        '-bf', '0',
        '-refs', '1',
        '-x264-params', x264Params,
        '-force_key_frames', forceKeyframesExpr,
        '-movflags', '+faststart',
    ];

    const runTranscode = async (args: string[], label: string): Promise<void> => {
        logBuffer.length = 0;
        try {
            const status = await ffmpeg.exec(args);
            if (status) throw new ProcessingError(`FFmpeg exited with status ${status}`);
        } catch (error) {
            if (logBuffer.length > 0) {
                attemptLogs.push(`[${label}]\n${logBuffer.join('\n')}`);
            }
            console.warn(`[ffmpeg transcode] ${label} failed`);
            throw error;
        }
    };

    try {
        // First attempt: copy audio (fastest)
        await runTranscode([...baseArgs, '-c:a', 'copy', 'output.mp4'], 'audio-copy');
    } catch {
        // Second attempt: re-encode audio
        try {
            await runTranscode([...baseArgs, '-c:a', 'aac', '-b:a', '256k', 'output.mp4'], 'audio-aac');
        } catch (secondError) {
            console.error('[ffmpeg transcode] both attempts failed', { attemptLogs });
            throw new ProcessingError(
                `FFmpeg transcode failed: ${secondError instanceof Error ? secondError.message : 'Unknown error'}`,
                attemptLogs.length > 0 ? { details: attemptLogs.join('\n\n') } : undefined,
            );
        }
    }

    const output = await ffmpeg.readFile('output.mp4');
    const outputData = output instanceof Uint8Array
        ? output
        : new Uint8Array(output as unknown as ArrayBuffer);

    const fileName = file.name.replace(/\.[^/.]+$/, '') + '.keyframes.mp4';
    return new File([outputData.slice().buffer], fileName, { type: 'video/mp4' });
}
