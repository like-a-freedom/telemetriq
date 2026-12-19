/**
 * Unit tests for video-codec-manager module.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createVideoCodecManager } from '../modules/videoProcessing/codecManager';
import type { VideoMeta } from '../core/types';

describe('video-codec-manager', () => {
    let manager: ReturnType<typeof createVideoCodecManager>;
    const mockVideoMeta: VideoMeta = {
        width: 1920,
        height: 1080,
        fps: 30,
        duration: 10,
        codec: 'avc1.640028',
        fileName: 'test.mp4',
        fileSize: 1000000,
    };

    let originalVideoDecoder: typeof VideoDecoder;
    let originalVideoEncoder: typeof VideoEncoder;

    beforeEach(() => {
        manager = createVideoCodecManager();
        originalVideoDecoder = globalThis.VideoDecoder;
        originalVideoEncoder = globalThis.VideoEncoder;
    });

    afterEach(() => {
        globalThis.VideoDecoder = originalVideoDecoder;
        globalThis.VideoEncoder = originalVideoEncoder;
    });

    describe('Safari HEVC input', () => {
        afterEach(() => vi.unstubAllGlobals());

        it.each([
            ['27.2', true, 'avc1.64002A'],
            ['27.2.1', true, 'avc1.64002A'],
            ['27.1', true, 'hvc1.1.6.L153.B0'],
            ['27.2', false, 'hvc1.1.6.L153.B0'],
        ])('selects a supported output for Safari %s with AVC support %s', async (version, avc, expected) => {
            vi.stubGlobal('navigator', { userAgent: `iPhone AppleWebKit/605.1.15 Version/${version} Mobile Safari/604.1` });
            const configure = vi.fn();
            vi.stubGlobal('VideoEncoder', class {
                static isConfigSupported = async (c: VideoEncoderConfig) => ({
                    supported: avc || !c.codec.startsWith('avc1'),
                });
                configure = configure;
            });
            const input = { ...mockVideoMeta, fps: 60, codec: 'hvc1.2.4.L153.B0' };
            const { encodeMeta } = await manager.createEncoder(input, input.codec, vi.fn(), vi.fn());
            expect(encodeMeta.codec).toBe(expected);
            expect(input.codec).toBe('hvc1.2.4.L153.B0');
            expect(configure).toHaveBeenCalledWith(expect.objectContaining({
                codec: expected, width: 1920, height: 1080, framerate: 60,
                hardwareAcceleration: 'prefer-hardware',
                ...(expected.startsWith('avc') ? { bitrateMode: 'variable', latencyMode: 'quality', bitrate: 22_500_000 } : {}),
            }));
        });

        it('excludes spoofed non-Safari UAs and supports integer Safari major versions', async () => {
            const check = async (ua: string) => {
                vi.stubGlobal('navigator', { userAgent: ua });
                const configure = vi.fn();
                vi.stubGlobal('VideoEncoder', class {
                    static isConfigSupported = async () => ({ supported: true });
                    configure = configure;
                });
                const input = { ...mockVideoMeta, fps: 60, codec: 'hvc1.2.4.L153.B0' };
                const { encodeMeta } = await manager.createEncoder(input, input.codec, vi.fn(), vi.fn());
                return encodeMeta.codec;
            };

            expect(await check('Mozilla/5.0 AppleWebKit/605.1.15 Version/27.2 Chrome/150.0 Safari/605.1.15')).toBe('hvc1.1.6.L153.B0');
            expect(await check('Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Version/27.2 Safari/537.36')).toBe('hvc1.1.6.L153.B0');
            expect(await check('Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/605.1.15 Version/28 Safari/605.1.15')).toBe('avc1.64002A');
        });

        it('patches implicit fullRange metadata only for Safari AVC exports', async () => {
            vi.stubGlobal('navigator', { userAgent: 'iPhone AppleWebKit/605.1.15 Version/27.2 Mobile Safari/604.1' });
            let capturedOutput: ((chunk: EncodedVideoChunk, metadata?: EncodedVideoChunkMetadata) => void) | undefined;
            vi.stubGlobal('VideoEncoder', class {
                static isConfigSupported = async () => ({ supported: true });
                constructor(init: VideoEncoderInit) {
                    capturedOutput = init.output;
                }
                configure() {}
            });
            const onChunk = vi.fn();
            const input = { ...mockVideoMeta, fps: 60, codec: 'hvc1.2.4.L153.B0' };
            await manager.createEncoder(input, input.codec, onChunk, vi.fn());

            const implicitSps = Uint8Array.from(
                '01640034ffe1000b27640034ac56806c01819001000428ee3cb0fdf8f800'.match(/../g)!.map(h => parseInt(h, 16)),
            );
            const dummyChunk = {} as EncodedVideoChunk;
            capturedOutput?.(dummyChunk, {
                decoderConfig: { codec: 'avc1.64002A', description: implicitSps, colorSpace: { fullRange: true } },
            });
            expect(onChunk.mock.calls[0]![1]?.decoderConfig?.colorSpace?.fullRange).toBe(false);

            capturedOutput?.(dummyChunk, {
                decoderConfig: { codec: 'avc1.64002A', description: implicitSps, colorSpace: { fullRange: false } },
            });
            expect(onChunk.mock.calls[1]![1]?.decoderConfig?.colorSpace?.fullRange).toBe(false);
        });

        it('falls back gracefully and closes encoder when isConfigSupported or configure throws', async () => {
            vi.stubGlobal('navigator', { userAgent: 'iPhone AppleWebKit/605.1.15 Version/27.2 Mobile Safari/604.1' });
            const close = vi.fn();
            vi.stubGlobal('VideoEncoder', class {
                static isConfigSupported = async (c: VideoEncoderConfig) => {
                    if (c.bitrateMode === 'variable') throw new Error('unsupported option');
                    return { supported: c.codec === 'hvc1.1.6.L153.B0' };
                };
                configure() {}
                close = close;
            });
            const input = { ...mockVideoMeta, fps: 60, codec: 'hvc1.2.4.L153.B0' };
            const { encodeMeta } = await manager.createEncoder(input, input.codec, vi.fn(), vi.fn());
            expect(encodeMeta.codec).toBe('hvc1.1.6.L153.B0');
            expect(close).not.toHaveBeenCalled();

            vi.stubGlobal('VideoEncoder', class {
                static isConfigSupported = async () => ({ supported: true });
                configure() { throw new Error('configure boom'); }
                close = close;
            });
            await expect(manager.createEncoder(input, input.codec, vi.fn(), vi.fn())).rejects.toThrow('configure boom');
            expect(close).toHaveBeenCalledTimes(1);
        });

        it('clamps high-bitrate 4K60 AVC bitrate and tolerates VFR fps > 60 on Safari', async () => {
            vi.stubGlobal('navigator', { userAgent: 'iPhone AppleWebKit/605.1.15 Version/27.2 Mobile Safari/604.1' });
            const configure = vi.fn();
            vi.stubGlobal('VideoEncoder', class {
                static isConfigSupported = async () => ({ supported: true });
                configure = configure;
            });
            // 4K60 with 100 Mbps HEVC source (1.5x would exceed 140 Mbps without clamping) and VFR 60.4 fps
            const input: VideoMeta = {
                ...mockVideoMeta,
                width: 3840,
                height: 2160,
                fps: 60.4,
                duration: 10,
                fileSize: 125_000_000,
                codec: 'hvc1.2.4.L153.B0',
            };
            const { encodeMeta } = await manager.createEncoder(input, input.codec, vi.fn(), vi.fn());
            expect(encodeMeta.codec).toBe('avc1.640034');
            expect(configure).toHaveBeenCalledWith(expect.objectContaining({
                codec: 'avc1.640034',
                bitrate: 140_000_000,
                hardwareAcceleration: 'prefer-hardware',
            }));
        });

        it('probes and selects hardware AVC on iOS 26.x / PWA / CriOS, falling back to Baseline if High stalls', async () => {
            const makeMockFrame = () => class {
                close() {}
            };
            // Case 1: iOS 26.2 real hardware — High profile outputs frames during probe
            vi.stubGlobal('navigator', {
                userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.2 Mobile/15E148 Safari/604.1',
            });
            vi.stubGlobal('VideoFrame', makeMockFrame());
            vi.stubGlobal('VideoEncoder', class {
                static isConfigSupported = async () => ({ supported: true });
                state = 'configured';
                private output: (c: any) => void;
                constructor(init: VideoEncoderInit) { this.output = init.output as any; }
                configure() {}
                encode() { this.output({}); }
                flush() { return Promise.resolve(); }
                close() { this.state = 'closed'; }
            });

            const input = { ...mockVideoMeta, fps: 60, codec: 'hvc1.2.4.L123.B0' };
            const mgr1 = createVideoCodecManager();
            const res1 = await mgr1.createEncoder(input, input.codec, vi.fn(), vi.fn());
            expect(res1.encodeMeta.codec).toBe('avc1.64002A');

            // Case 2: iOS PWA without Safari/Version — High stalls (0 outputs), Baseline works
            vi.stubGlobal('navigator', {
                userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
            });
            vi.stubGlobal('VideoEncoder', class {
                static isConfigSupported = async () => ({ supported: true });
                state = 'configured';
                private output: (c: any) => void;
                private codec = '';
                constructor(init: VideoEncoderInit) { this.output = init.output as any; }
                configure(cfg: VideoEncoderConfig) { this.codec = cfg.codec; }
                encode() {
                    if (this.codec.startsWith('avc1.42e0')) this.output({});
                }
                flush() {
                    if (this.codec.startsWith('avc1.42e0')) return Promise.resolve();
                    return Promise.reject(new Error('stalled'));
                }
                close() { this.state = 'closed'; }
            });

            const mgr2 = createVideoCodecManager();
            const res2 = await mgr2.createEncoder(input, input.codec, vi.fn(), vi.fn());
            expect(res2.encodeMeta.codec).toBe('avc1.42e02A');
        });

        it('closes decoder if configure throws', async () => {
            const close = vi.fn();
            vi.stubGlobal('VideoDecoder', class {
                static isConfigSupported = async () => ({ supported: true });
                configure() { throw new Error('decode configure boom'); }
                close = close;
            });
            await expect(manager.createDecoder('avc1.64001e', undefined, vi.fn(), vi.fn()))
                .rejects.toThrow('decode configure boom');
            expect(close).toHaveBeenCalledTimes(1);
        });
    });

    describe('createDecoder', () => {
        it('uses the default decoder when hardware is unavailable', async () => {
            const configure = vi.fn();
            globalThis.VideoDecoder = class {
                static isConfigSupported = vi.fn().mockResolvedValue({ supported: false });
                configure = configure;
            } as unknown as typeof VideoDecoder;
            const description = new Uint8Array([1, 2, 3]).buffer;
            await manager.createDecoder('avc1.64001e', description, vi.fn(), vi.fn());
            expect(configure).toHaveBeenCalledWith({ codec: 'avc1.64001e', description });
        });

        it('should create VideoDecoder with correct config', async () => {
            const onFrame = vi.fn();
            const onError = vi.fn();

            globalThis.VideoDecoder = class MockVideoDecoder {
                static isConfigSupported = vi.fn().mockResolvedValue({ supported: true });
                configure = vi.fn();
            } as any;

            const decoder = await manager.createDecoder('avc1.640028', undefined, onFrame, onError);

            expect(decoder).toBeDefined();
        });

        it('should include description when provided', async () => {
            const description = new Uint8Array([1, 2, 3]).buffer;
            const configureSpy = vi.fn();

            globalThis.VideoDecoder = class MockVideoDecoder {
                static isConfigSupported = vi.fn().mockResolvedValue({ supported: true });
                configure = configureSpy;
                set output(_: any) { }
                set error(_: any) { }
            } as any;

            await manager.createDecoder('avc1.640028', description, vi.fn(), vi.fn());

            expect(configureSpy).toHaveBeenCalled();
            const config = configureSpy.mock.calls[0]?.[0];
            expect(config).toBeDefined();
            expect(config?.description).toBe(description);
        });

        it('requests hardware acceleration by default', async () => {
            const configureSpy = vi.fn();

            globalThis.VideoDecoder = class MockVideoDecoder {
                static isConfigSupported = vi.fn().mockResolvedValue({ supported: true });
                configure = configureSpy;
            } as any;

            await manager.createDecoder('hvc1.1.6.L153.B0', undefined, vi.fn(), vi.fn());

            expect(configureSpy).toHaveBeenCalledWith(expect.objectContaining({
                codec: 'hvc1.1.6.L153.B0',
                hardwareAcceleration: 'prefer-hardware',
            }));
        });
    });

    describe('isVideoTrackDecodable', () => {
        it('should return true when config is supported', async () => {
            globalThis.VideoDecoder = {
                isConfigSupported: vi.fn().mockResolvedValue({ supported: true }),
            } as any;

            const result = await manager.isVideoTrackDecodable('avc1.640028');
            expect(result).toBe(true);
        });

        it('should return false when config is not supported', async () => {
            globalThis.VideoDecoder = {
                isConfigSupported: vi.fn().mockResolvedValue({ supported: false }),
            } as any;

            const result = await manager.isVideoTrackDecodable('unsupported');
            expect(result).toBe(false);
        });

        it('should return false when check throws', async () => {
            globalThis.VideoDecoder = {
                isConfigSupported: vi.fn().mockRejectedValue(new Error('error')),
            } as any;

            const result = await manager.isVideoTrackDecodable('avc1.640028');
            expect(result).toBe(false);
        });
    });

    describe('createEncoder', () => {
        it('uses the source file size when estimating target bitrate', async () => {
            const supportedConfigs: VideoEncoderConfig[] = [];

            globalThis.VideoEncoder = class MockVideoEncoder {
                static isConfigSupported = vi.fn(async (config: VideoEncoderConfig) => {
                    supportedConfigs.push(config);
                    return { supported: true };
                });
                state = 'unconfigured';
                configure() { }
                set output(_: any) { }
                set error(_: any) { }
            } as any;

            const richSourceMeta: VideoMeta = {
                ...mockVideoMeta,
                width: 3840,
                height: 2160,
                fps: 60,
                codec: 'hvc1',
                fileSize: 100_000_000,
            };

            await manager.createEncoder(richSourceMeta, 'hvc1.1.6.L153.B0', vi.fn(), vi.fn());

            expect(supportedConfigs[0]?.bitrate).toBeGreaterThanOrEqual(80_000_000);
        });

        it('rejects unsupported source dimensions instead of silently downscaling', async () => {
            globalThis.VideoEncoder = class {
                static async isConfigSupported(config: VideoEncoderConfig) {
                    return { supported: config.width < 3840 };
                }
                configure() {}
                close() {}
            } as unknown as typeof VideoEncoder;

            const source = { ...mockVideoMeta, width: 3840, height: 2160 };
            await expect(manager.createEncoder(source, source.codec, vi.fn(), vi.fn()))
                .rejects.toThrow(/resolution/);
        });

        it('should throw when no codec is supported', async () => {
            globalThis.VideoEncoder = class MockVideoEncoder {
                static isConfigSupported = vi.fn().mockResolvedValue({ supported: false });
                state = 'unconfigured';
                configure() { }
                close() { }
                set output(_: any) { }
                set error(_: any) { }
            } as any;

            await expect(
                manager.createEncoder(mockVideoMeta, 'avc1.640028', vi.fn(), vi.fn())
            ).rejects.toThrow();
        });

        it('prefers hardware-accelerated AVC over software HEVC when HEVC hardware is unavailable', async () => {
            const configureSpy = vi.fn();
            const checkedConfigs: VideoEncoderConfig[] = [];

            globalThis.VideoEncoder = class MockVideoEncoder {
                static isConfigSupported = vi.fn(async (config: VideoEncoderConfig) => {
                    checkedConfigs.push(config);
                    const isSoftwareHevc =
                        (config.codec.startsWith('hvc1') || config.codec.startsWith('hev1'))
                        && config.hardwareAcceleration === 'prefer-software';
                    const isHardwareAvc =
                        config.codec.startsWith('avc1')
                        && config.hardwareAcceleration === 'prefer-hardware';
                    return { supported: isSoftwareHevc || isHardwareAvc };
                });
                state = 'unconfigured';
                configure = configureSpy;
                set output(_: any) { }
                set error(_: any) { }
            } as any;

            await manager.createEncoder(mockVideoMeta, 'hvc1.1.6.L153.B0', vi.fn(), vi.fn());

            expect(configureSpy).toHaveBeenCalledWith(expect.objectContaining({
                codec: expect.stringMatching(/^avc1\./),
                hardwareAcceleration: 'prefer-hardware',
            }));
            expect(checkedConfigs.every((c) => c.hardwareAcceleration === 'prefer-hardware')).toBe(true);
        });

        it('falls back to no-preference and prefer-software only after all hardware candidates fail', async () => {
            const configureSpy = vi.fn();

            globalThis.VideoEncoder = class MockVideoEncoder {
                static isConfigSupported = vi.fn(async (config: VideoEncoderConfig) => ({
                    supported: config.codec === 'hvc1.1.6.L153.B0' && config.hardwareAcceleration === 'prefer-software',
                }));
                state = 'unconfigured';
                configure = configureSpy;
                set output(_: any) { }
                set error(_: any) { }
            } as any;

            await manager.createEncoder(mockVideoMeta, 'hvc1.1.6.L153.B0', vi.fn(), vi.fn());

            expect(configureSpy).toHaveBeenCalledWith(expect.objectContaining({
                codec: 'hvc1.1.6.L153.B0',
                hardwareAcceleration: 'prefer-software',
            }));
        });
    });
});
