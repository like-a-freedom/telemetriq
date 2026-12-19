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

// Safari 27.2 fixed stalls in WebCodecs AVC Main/High. On earlier versions
// retain the source-first policy, as on other engines.
function preferSafariAvc(): boolean {
    const ua = globalThis.navigator?.userAgent ?? '';
    if (!ua.includes('Safari/') || !ua.includes('AppleWebKit/')) return false;
    if (/Chrome|Chromium|Edg|OPR|Firefox|FxiOS|CriOS|EdgiOS|SamsungBrowser|Android/i.test(ua)) return false;
    const version = /Version\/(\d+)(?:\.(\d+))?/.exec(ua);
    if (!version) return false;
    const major = Number(version[1]);
    const minor = Number(version[2] ?? 0);
    return major > 27 || (major === 27 && minor >= 2);
}

export function createVideoCodecManager(): VideoCodecManager {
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
                // source resolution or frame rate. Stay within the export budget.
                const avcBitrate = Math.round(targetBitrate * 1.5);
                const blocks = Math.ceil(common.width / 16) * Math.ceil(common.height / 16);
                if (/^(hvc1|hev1)/i.test(sourceCodec) && preferSafariAvc()
                    && avcBitrate <= 140_000_000 && blocks <= 36864 && blocks * targetMeta.fps <= 2073600) {
                    const candidate: VideoEncoderConfig = {
                        ...common,
                        codec: blocks <= 8704 && blocks * targetMeta.fps <= 522240 && avcBitrate <= 62500000
                            ? 'avc1.64002A' : 'avc1.640034',
                        hardwareAcceleration: 'prefer-hardware',
                        bitrateMode: 'variable',
                        latencyMode: 'quality',
                        bitrate: avcBitrate,
                    };
                    try {
                        if ((await VideoEncoder.isConfigSupported(candidate)).supported) {
                            safariAvc = true;
                            return candidate;
                        }
                    } catch {
                        // Fall through to standard candidate selection.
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
