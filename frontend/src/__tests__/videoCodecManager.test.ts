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
