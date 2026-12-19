/**
 * Unit tests for muxer module.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { DemuxedMedia } from '../modules/videoProcessingTypes';
import type { VideoMeta } from '../core/types';

class MockBufferTarget { }
class MockStreamTarget {
    writable: WritableStream;
    options?: unknown;
    constructor(writable: WritableStream, options?: unknown) {
        this.writable = writable;
        this.options = options;
    }
}
class MockMp4OutputFormat { }

const mockVideoSourceCodecs: string[] = [];
const mockAddVideoTrack = vi.fn();

class MockEncodedVideoPacketSource {
    add = vi.fn().mockResolvedValue(undefined);
    constructor(codec: string) {
        mockVideoSourceCodecs.push(codec);
    }
}

class MockEncodedAudioPacketSource {
    add = vi.fn().mockResolvedValue(undefined);
}

class MockOutput {
    target: { buffer: ArrayBuffer | null } = { buffer: new Uint8Array([1, 2, 3, 4, 5]).buffer };
    start = vi.fn().mockResolvedValue(undefined);
    finalize = vi.fn().mockResolvedValue(undefined);
    addVideoTrack = mockAddVideoTrack;
    addAudioTrack = vi.fn();
}

const mockEncodedPacket = {
    fromEncodedChunk: vi.fn(),
};

vi.mock('mediabunny', () => ({
    __esModule: true,
    EncodedPacket: mockEncodedPacket,
    Output: MockOutput,
    EncodedVideoPacketSource: MockEncodedVideoPacketSource,
    EncodedAudioPacketSource: MockEncodedAudioPacketSource,
    BufferTarget: MockBufferTarget,
    StreamTarget: MockStreamTarget,
    Mp4OutputFormat: MockMp4OutputFormat,
}));

const { createMuxer } = await import('../modules/muxer');

class MockEncodedVideoChunk {
    data: Uint8Array | ArrayBuffer;
    type: EncodedVideoChunkType;
    timestamp: number;
    duration: number;

    constructor(init: { type?: EncodedVideoChunkType; timestamp?: number; duration?: number; data?: Uint8Array }) {
        this.data = init.data ?? new Uint8Array();
        this.type = init.type ?? 'key';
        this.timestamp = init.timestamp ?? 0;
        this.duration = init.duration ?? 0;
    }

    get byteLength(): number {
        return this.data instanceof Uint8Array ? this.data.byteLength : (this.data ? this.data.byteLength : 0);
    }

    copyTo(dest: Uint8Array) {
        const src = this.data instanceof Uint8Array ? this.data : new Uint8Array(this.data || 0);
        const len = Math.min(src.length, dest.length);
        if (len > 0) dest.set(src.subarray(0, len), 0);
        return dest;
    }
}

const originalEncodedVideoChunk = (globalThis as any).EncodedVideoChunk;
const originalEncodedAudioChunk = (globalThis as any).EncodedAudioChunk;

describe('muxer', () => {
    let muxer: ReturnType<typeof createMuxer>;

    const mockVideoMeta: VideoMeta = {
        width: 1920,
        height: 1080,
        fps: 30,
        duration: 10,
        codec: 'avc1.640028',
        fileName: 'test.mp4',
        fileSize: 1000000,
    };

    const mockDemuxed: DemuxedMedia = {
        videoTrack: {
            id: 1,
            codec: 'avc1.640028',
            codecName: 'avc1',
            timescale: 1_000_000,
        },
        audioTrack: {
            id: 2,
            codec: 'mp4a.40.2',
            codecName: 'aac',
            timescale: 1_000_000,
            audio: { channel_count: 2, sample_rate: 48000 },
            decoderConfig: { codec: 'mp4a.40.2', numberOfChannels: 2, sampleRate: 48000, description: new Uint8Array([1]) } as any,
        },
        videoSamples: [{
            data: new Uint8Array([1, 2, 3]).buffer as ArrayBuffer,
            duration: 1_000,
            dts: 0,
            cts: 0,
            timescale: 1_000_000,
            is_rap: true,
        }],
        audioSamples: [{
            data: new Uint8Array([4, 5, 6]).buffer as ArrayBuffer,
            duration: 1_000,
            dts: 0,
            cts: 0,
            timescale: 1_000_000,
            is_rap: true,
        }],
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mockEncodedPacket.fromEncodedChunk.mockReset();
        muxer = createMuxer();

        (globalThis as any).EncodedVideoChunk = MockEncodedVideoChunk;
        (globalThis as any).EncodedAudioChunk = MockEncodedVideoChunk;
    });

    afterEach(() => {
        (globalThis as any).EncodedVideoChunk = originalEncodedVideoChunk;
        (globalThis as any).EncodedAudioChunk = originalEncodedAudioChunk;
    });

    describe('muxMp4', () => {
        it('should mux video and audio tracks', async () => {
            mockEncodedPacket.fromEncodedChunk.mockImplementation((chunk: any) => ({
                data: chunk.data instanceof Uint8Array ? chunk.data : new Uint8Array(chunk.data || 0),
                timestamp: chunk.timestamp,
                duration: chunk.duration,
                type: chunk.type,
            }));

            const encodedChunks = [new MockEncodedVideoChunk({
                type: 'key',
                timestamp: 0,
                duration: 1_000,
                data: new Uint8Array([
                    0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f, 0xe5, 0x88,
                    0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x06, 0xe2,
                    0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x99,
                ]),
            })];

            const result = await muxer.muxMp4(
                mockDemuxed,
                encodedChunks,
                { codec: 'avc1.640028', codedWidth: 1920, codedHeight: 1080, description: new Uint8Array([1]) } as VideoDecoderConfig,
                mockVideoMeta,
            );

            expect(mockEncodedPacket.fromEncodedChunk).toHaveBeenCalled();
            expect(result).toBeInstanceOf(Blob);
            expect((result as Blob).type).toBe('video/mp4');
        });

        it('should create streaming mux session', async () => {
            const abortController = new AbortController();

            mockEncodedPacket.fromEncodedChunk.mockReturnValue({});

            const session = await muxer.startStreamingMuxSession(
                mockDemuxed,
                mockVideoMeta,
                abortController.signal,
            );

            expect(session).toHaveProperty('enqueueVideoChunk');
            expect(session).toHaveProperty('flushVideoQueue');
            expect(session).toHaveProperty('finalize');

            expect(typeof session.enqueueVideoChunk).toBe('function');
            expect(typeof session.flushVideoQueue).toBe('function');
            expect(typeof session.finalize).toBe('function');
        });

        it('should handle video-only muxing without audio track', async () => {
            mockEncodedPacket.fromEncodedChunk.mockImplementation((chunk: any) => ({
                data: chunk.data instanceof Uint8Array ? chunk.data : new Uint8Array(chunk.data || 0),
                timestamp: chunk.timestamp,
                duration: chunk.duration,
                type: chunk.type,
            }));

            const videoOnlyDemuxed = {
                ...mockDemuxed,
                audioTrack: undefined,
                audioSamples: [],
            };

            const encodedChunks = [new MockEncodedVideoChunk({
                type: 'key',
                timestamp: 0,
                duration: 1_000,
                data: new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x42]),
            })];

            const result = await muxer.muxMp4(
                videoOnlyDemuxed,
                encodedChunks,
                { codec: 'avc1.640028', codedWidth: 1920, codedHeight: 1080, description: new Uint8Array([1]) } as VideoDecoderConfig,
                mockVideoMeta,
            );

            expect(result).toBeInstanceOf(Blob);
            expect((result as Blob).type).toBe('video/mp4');
        });

        it('uses OPFS createSyncAccessHandle in Web Workers when createWritable is unavailable', async () => {
            const syncHandle = {
                write: vi.fn((data: Uint8Array) => data.byteLength),
                flush: vi.fn(),
                close: vi.fn(),
                truncate: vi.fn(),
            };
            const opfsFile = new File([new Uint8Array([1, 2, 3])], 'out.mp4', { type: 'video/mp4' });
            const fileHandle = {
                name: 'tmq-mux-sync.mp4',
                createSyncAccessHandle: vi.fn().mockResolvedValue(syncHandle),
                getFile: vi.fn().mockResolvedValue(opfsFile),
            };
            const root = {
                getFileHandle: vi.fn().mockResolvedValue(fileHandle),
                removeEntry: vi.fn().mockResolvedValue(undefined),
            };

            const originalStorage = navigator.storage;
            Object.defineProperty(navigator, 'storage', {
                value: { getDirectory: vi.fn().mockResolvedValue(root) },
                configurable: true,
            });

            try {
                const abortController = new AbortController();
                const session = await muxer.startStreamingMuxSession(
                    mockDemuxed,
                    mockVideoMeta,
                    abortController.signal,
                );

                expect(session.opfsAvailable).toBe(true);
                expect(fileHandle.createSyncAccessHandle).toHaveBeenCalledTimes(1);

                const blob = await session.finalize([], undefined);
                expect(blob).toBe(opfsFile);
                expect(syncHandle.flush).toHaveBeenCalledTimes(1);
                expect(syncHandle.close).toHaveBeenCalledTimes(1);
            } finally {
                Object.defineProperty(navigator, 'storage', {
                    value: originalStorage,
                    configurable: true,
                });
            }
        });

        it('omits fixed frameRate and uses encoded output codec in both muxers', async () => {
            mockVideoSourceCodecs.length = 0;
            mockAddVideoTrack.mockClear();
            const hevcSource = {
                ...mockDemuxed,
                videoTrack: { ...mockDemuxed.videoTrack, codec: 'hvc1.2.4.L153.B0' },
            };
            const avcMeta = { ...mockVideoMeta, codec: 'avc1.64002A' };

            const buffered = await muxer.muxMp4(
                hevcSource,
                [new MockEncodedVideoChunk({ type: 'key', timestamp: 0, duration: 1_000, data: new Uint8Array([1]) })],
                { codec: 'avc1.640034', codedWidth: 1920, codedHeight: 1080 },
                avcMeta,
            );
            expect(buffered.size).toBeGreaterThan(0);
            expect(mockVideoSourceCodecs).toEqual(['avc']);
            expect(mockAddVideoTrack).toHaveBeenCalledTimes(1);
            expect(mockAddVideoTrack.mock.calls[0]).toHaveLength(1);

            mockVideoSourceCodecs.length = 0;
            mockAddVideoTrack.mockClear();
            await muxer.startStreamingMuxSession(
                hevcSource,
                avcMeta,
                new AbortController().signal,
            );
            expect(mockVideoSourceCodecs).toEqual(['avc']);
            expect(mockAddVideoTrack).toHaveBeenCalledTimes(1);
            expect(mockAddVideoTrack.mock.calls[0]).toHaveLength(1);

            mockVideoSourceCodecs.length = 0;
            mockAddVideoTrack.mockClear();
            await muxer.startStreamingMuxSession(
                hevcSource,
                { ...avcMeta, codec: '' },
                new AbortController().signal,
            );
            expect(mockVideoSourceCodecs).toEqual(['hevc']);
            expect(mockAddVideoTrack).toHaveBeenCalledTimes(1);
            expect(mockAddVideoTrack.mock.calls[0]).toHaveLength(1);
        });
        it('writes rotation track metadata only when non-zero rotation is requested', async () => {
            mockAddVideoTrack.mockClear();
            await muxer.muxMp4(
                mockDemuxed,
                [new MockEncodedVideoChunk({ type: 'key', timestamp: 0, duration: 1_000, data: new Uint8Array([1]) })],
                { codec: 'avc1.64002A', codedWidth: 1920, codedHeight: 1080 },
                mockVideoMeta,
                undefined,
                90,
            );
            expect(mockAddVideoTrack).toHaveBeenCalledTimes(1);
            expect(mockAddVideoTrack.mock.calls[0]?.[1]).toEqual({ rotation: 90 });

            mockAddVideoTrack.mockClear();
            await muxer.startStreamingMuxSession(
                mockDemuxed,
                mockVideoMeta,
                new AbortController().signal,
                270,
            );
            expect(mockAddVideoTrack).toHaveBeenCalledTimes(1);
            expect(mockAddVideoTrack.mock.calls[0]?.[1]).toEqual({ rotation: 270 });
        });
    });
});
