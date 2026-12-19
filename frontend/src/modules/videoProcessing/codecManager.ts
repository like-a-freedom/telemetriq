import { hasImplicitAvcRange } from './avcRange';
import type { VideoMeta } from '../../core/types';
import { ProcessingError } from '../../core/errors';
import {
    getCodecCandidates,
    estimateTargetBitrate,
} from './codecUtils';

export interface VideoCodecManager {
    createDecoder(
        codec: string,
        description: AllowSharedBufferSource | undefined,
        onFrame: (frame: VideoFrame) => void,
        onError: (message: string) => void,
    ): Promise<VideoDecoder>;

    isVideoTrackDecodable(codec: string, description?: AllowSharedBufferSource): Promise<boolean>;

    createEncoder(
        meta: VideoMeta,
        sourceCodec: string,
        onChunk: (chunk: EncodedVideoChunk, metadata?: EncodedVideoChunkMetadata) => void,
        onError: (message: string) => void,
    ): Promise<{ encoder: VideoEncoder; encodeMeta: VideoMeta }>;
}

const HARDWARE_PREFERENCE_ORDER: readonly HardwareAcceleration[] = [
    'prefer-hardware',
    'no-preference',
    'prefer-software',
];

const ENCODER_PROBE_FRAME_COUNT = 6;
const ENCODER_PROBE_TIMEOUT_MS = 800;

function isAppleMobileUserAgent(ua: string): boolean {
    if (/iPhone|iPod|iPad/i.test(ua)) return true;
    return ua.includes('Macintosh') && (globalThis.navigator?.maxTouchPoints ?? 0) > 1;
}

// Every browser and PWA on iOS/iPadOS runs Apple WebKit + VideoToolbox, where
// WebCodecs HEVC encoding runs ~35x slower (~6 fps) than hardware AVC (~200 fps).
function isAppleWebKit(): boolean {
    const ua = globalThis.navigator?.userAgent ?? '';
    if (!ua.includes('AppleWebKit/')) return false;
    if (isAppleMobileUserAgent(ua)) return true;
    if (!ua.includes('Safari/')) return false;
    return !/Chrome|Chromium|Edg|OPR|Firefox|FxiOS|CriOS|EdgiOS|SamsungBrowser|Android/i.test(ua);
}

// Safari 27.2 fixed stalls in WebCodecs AVC Main/High (WebKit #324827/#324943).
// Earlier WebKit versions and PWAs without Version/ are verified with a fast 6-frame probe.
function isKnownStallFreeSafariAvc(): boolean {
    if (!isAppleWebKit()) return false;
    const ua = globalThis.navigator?.userAgent ?? '';
    const version = /Version\/(\d+)(?:\.(\d+))?/.exec(ua);
    if (!version) return false;
    const major = Number(version[1]);
    const minor = Number(version[2] ?? 0);
    return major > 27 || (major === 27 && minor >= 2);
}

async function probeEncoderOutputsFrames(config: VideoEncoderConfig): Promise<boolean> {
    if (typeof VideoEncoder !== 'function' || typeof VideoFrame !== 'function') return false;
    if ((config.width ?? 0) < 2 || (config.height ?? 0) < 2) return false;

    let outputCount = 0;
    let errored = false;
    let probeEncoder: VideoEncoder | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    try {
        probeEncoder = new VideoEncoder({
            output() {
                outputCount += 1;
            },
            error() {
                errored = true;
            },
        });
        if (typeof probeEncoder.encode !== 'function' || typeof probeEncoder.flush !== 'function') {
            return false;
        }
        probeEncoder.configure(config);

        const width = config.width;
        const height = config.height;
        const codedWidth = width + (width & 1);
        const codedHeight = height + (height & 1);
        const ySize = codedWidth * codedHeight;
        const uvSize = (codedWidth >> 1) * (codedHeight >> 1) * 2;
        const blankNv12 = new Uint8Array(ySize + uvSize);
        blankNv12.fill(128, ySize);

        for (let i = 0; i < ENCODER_PROBE_FRAME_COUNT; i += 1) {
            if (errored) return false;
            const probeFrame = new VideoFrame(blankNv12, {
                format: 'NV12',
                codedWidth,
                codedHeight,
                timestamp: i * 16_667,
                duration: 16_667,
            });
            try {
                probeEncoder.encode(probeFrame, i === 0 ? { keyFrame: true } : undefined);
            } finally {
                probeFrame.close();
            }
        }

        const flushed = await Promise.race<boolean>([
            probeEncoder.flush().then(() => !errored && outputCount > 0, () => false),
            new Promise<boolean>((resolve) => {
                timerId = setTimeout(() => resolve(false), ENCODER_PROBE_TIMEOUT_MS);
            }),
        ]);
        return flushed;
    } catch {
        return false;
    } finally {
        if (timerId !== null) clearTimeout(timerId);
        if (probeEncoder && probeEncoder.state !== 'closed') {
            try {
                probeEncoder.close();
            } catch {
                // ignore cleanup errors on stalled encoder
            }
        }
    }
}

export function createVideoCodecManager(): VideoCodecManager {
    const probeCache = new Map<string, boolean>();
    return {
        async createDecoder(
            codec: string,
            description: AllowSharedBufferSource | undefined,
            onFrame: (frame: VideoFrame) => void,
            onError: (message: string) => void,
        ): Promise<VideoDecoder> {
            const decoder = new VideoDecoder({
                output: onFrame,
                error: (e: DOMException) => {
                    onError(`Video decoding error: ${e.message}`);
                },
            });

            const decoderConfig: VideoDecoderConfig = {
                codec,
                hardwareAcceleration: 'prefer-hardware',
            };
            if (description) decoderConfig.description = description;
            // The track check uses the default decoder. Chromium can reject
            // the same codec when hardware acceleration is explicitly requested.
            try {
                const support = await VideoDecoder.isConfigSupported(decoderConfig);
                if (!support.supported) delete decoderConfig.hardwareAcceleration;
            } catch {
                delete decoderConfig.hardwareAcceleration;
            }
            try {
                decoder.configure(decoderConfig);
            } catch (error) {
                decoder.close();
                throw error;
            }
            return decoder;
        },

        async isVideoTrackDecodable(
            codec: string,
            description?: AllowSharedBufferSource,
        ): Promise<boolean> {
            try {
                const config: VideoDecoderConfig = { codec };
                if (description) config.description = description;

                const support = await VideoDecoder.isConfigSupported(config);
                return support.supported === true;
            } catch {
                return false;
            }
        },

        async createEncoder(
            meta: VideoMeta,
            sourceCodec: string,
            onChunk: (chunk: EncodedVideoChunk, metadata?: EncodedVideoChunkMetadata) => void,
            onError: (message: string) => void,
        ): Promise<{ encoder: VideoEncoder; encodeMeta: VideoMeta }> {
            let safariAvc = false;
            const encoder = new VideoEncoder({
                output(chunk, metadata) {
                    const config = metadata?.decoderConfig;
                    if (safariAvc && config?.colorSpace?.fullRange && hasImplicitAvcRange(config.description)) {
                        onChunk(chunk, {
                            ...metadata,
                            decoderConfig: { ...config, colorSpace: { ...config.colorSpace, fullRange: false } },
                        });
                    } else {
                        onChunk(chunk, metadata);
                    }
                },
                error: (e: DOMException) => {
                    onError(`Video encoding error: ${e.message}`);
                },
            });

            const encodeMeta: VideoMeta = { ...meta };

            const configureWithCandidates = async (
                codecCandidates: string[],
                targetMeta: VideoMeta,
            ): Promise<VideoEncoderConfig | undefined> => {
                const targetBitrate = estimateTargetBitrate(meta, targetMeta, meta.fileSize);
                const common: Omit<VideoEncoderConfig, 'codec' | 'hardwareAcceleration'> = {
                    width: targetMeta.width,
                    height: targetMeta.height,
                    bitrate: targetBitrate,
                    framerate: targetMeta.fps,
                };

                // Allow extra bits for AVC relative to HEVC without lowering the
                // source resolution or frame rate. Clamp within the 140 Mbps export budget
                // so high-bitrate 4K60 clips never fall back to WebKit's ~6 fps HEVC path.
                const avcBitrate = Math.min(140_000_000, Math.round(targetBitrate * 1.5));
                const blocks = Math.ceil(common.width / 16) * Math.ceil(common.height / 16);
                const levelFps = Math.min(Math.max(1, targetMeta.fps), 60);
                if (/^(hvc1|hev1)/i.test(sourceCodec) && isAppleWebKit()
                    && blocks <= 36864 && blocks * levelFps <= 2073600) {
                    const useLevel42 = blocks <= 8704 && blocks * levelFps <= 522240 && avcBitrate <= 62_500_000;
                    const highCandidate: VideoEncoderConfig = {
                        ...common,
                        codec: useLevel42 ? 'avc1.64002A' : 'avc1.640034',
                        hardwareAcceleration: 'prefer-hardware',
                        bitrateMode: 'variable',
                        latencyMode: 'quality',
                        bitrate: avcBitrate,
                    };

                    const tryAppleAvcCandidate = async (
                        candidate: VideoEncoderConfig,
                        requireProbe: boolean,
                    ): Promise<VideoEncoderConfig | undefined> => {
                        try {
                            if (!(await VideoEncoder.isConfigSupported(candidate)).supported) {
                                return undefined;
                            }
                            if (requireProbe) {
                                const cacheKey = `${candidate.codec}|${candidate.width}x${candidate.height}|${candidate.hardwareAcceleration}`;
                                let works = probeCache.get(cacheKey);
                                if (works === undefined) {
                                    works = await probeEncoderOutputsFrames(candidate);
                                    probeCache.set(cacheKey, works);
                                }
                                if (!works) return undefined;
                            }
                            safariAvc = true;
                            return candidate;
                        } catch {
                            return undefined;
                        }
                    };

                    const knownSafe = isKnownStallFreeSafariAvc();
                    const pickedHigh = await tryAppleAvcCandidate(highCandidate, !knownSafe);
                    if (pickedHigh) return pickedHigh;

                    if (!knownSafe) {
                        const baselineCandidate: VideoEncoderConfig = {
                            ...highCandidate,
                            codec: useLevel42 ? 'avc1.42e02A' : 'avc1.42e034',
                        };
                        const pickedBaseline = await tryAppleAvcCandidate(baselineCandidate, true);
                        if (pickedBaseline) return pickedBaseline;
                    }
                }

                for (const hardwareAcceleration of HARDWARE_PREFERENCE_ORDER) {
                    for (const codec of codecCandidates) {
                        const candidate: VideoEncoderConfig = {
                            ...common,
                            codec,
                            hardwareAcceleration,
                        };
                        try {
                            const support = await VideoEncoder.isConfigSupported(candidate);
                            if (support.supported) {
                                return candidate;
                            }
                        } catch {
                            // Try next candidate.
                        }
                    }
                }

                return undefined;
            };

            const codecCandidates = getCodecCandidates(meta, sourceCodec);
            const supportedConfig = await configureWithCandidates(codecCandidates, encodeMeta);

            if (!supportedConfig) {
                encoder.close();
                throw new ProcessingError('Unable to find a supported codec configuration for this resolution. Try another browser with support for the source resolution.');
            }

            encodeMeta.codec = supportedConfig.codec;
            try {
                encoder.configure(supportedConfig);
            } catch (error) {
                encoder.close();
                throw error;
            }
            return { encoder, encodeMeta };
        },
    };
}
