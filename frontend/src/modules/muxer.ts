import type { DemuxedMedia, Mp4Sample, StreamingMuxSession } from './videoProcessingTypes';
import { ProcessingError } from '../core/errors';
import {
    BufferTarget,
    EncodedAudioPacketSource,
    EncodedPacket,
    EncodedVideoPacketSource,
    Mp4OutputFormat,
    Output,
    StreamTarget,
    type StreamTargetChunk,
} from 'mediabunny';
import { toMediabunnyVideoCodec, toMediabunnyAudioCodec } from './videoProcessing/codecUtils';
import type { VideoMeta } from '../core/types';
import type { VideoRotation } from './videoProcessing/frameOrientation';

export interface Muxer {
    muxMp4(
        demuxed: DemuxedMedia,
        encodedChunks: EncodedVideoChunk[],
        decoderConfig: VideoDecoderConfig | undefined,
        meta: VideoMeta,
        onMuxProgress?: (percent: number) => void,
        rotation?: VideoRotation,
    ): Promise<Blob>;

    startStreamingMuxSession(
        demuxed: DemuxedMedia,
        meta: VideoMeta,
        abortSignal: AbortSignal,
        rotation?: VideoRotation,
    ): Promise<StreamingMuxSession>;
}

interface SyncAccessHandleLike {
    write(buffer: BufferSource, options?: { at?: number }): number;
    flush(): void;
    close(): void;
    truncate?(newSize: number): void;
}

interface WorkerFileSystemFileHandle extends FileSystemFileHandle {
    createSyncAccessHandle?: () => Promise<SyncAccessHandleLike>;
}

interface OpfsResources {
    fileHandle: FileSystemFileHandle;
    closeHandle: () => Promise<void>;
    root: FileSystemDirectoryHandle;
}

function createWritableFromSyncHandle(syncHandle: SyncAccessHandleLike): {
    writable: WritableStream<StreamTargetChunk>;
    closeHandle: () => Promise<void>;
} {
    let closed = false;
    const closeOnce = (): void => {
        if (closed) return;
        closed = true;
        syncHandle.flush();
        syncHandle.close();
    };

    const writable = new WritableStream<StreamTargetChunk>({
        write(chunk) {
            if (chunk.type === 'write') {
                syncHandle.write(chunk.data, { at: chunk.position });
            }
        },
        close() {
            closeOnce();
        },
        abort() {
            closeOnce();
        },
    });

    return {
        writable,
        closeHandle: async () => {
            closeOnce();
        },
    };
}

const OPFS_FILE_PREFIX = 'tmq-mux-';

let deferredOpfsCleanup: Array<{ root: FileSystemDirectoryHandle; name: string }> = [];

async function scheduleOpfsCleanup(opfs: OpfsResources): Promise<void> {
    deferredOpfsCleanup.push({ root: opfs.root, name: opfs.fileHandle.name });
}

async function runScheduledOpfsCleanup(): Promise<void> {
    const pending = deferredOpfsCleanup;
    deferredOpfsCleanup = [];

    for (const { root, name } of pending) {
        try {
            await root.removeEntry(name);
        } catch {
            // best-effort cleanup
        }
    }
}

async function cleanupStaleOpfsFiles(root: FileSystemDirectoryHandle): Promise<void> {
    const iterableRoot = root as FileSystemDirectoryHandle & {
        entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
    };
    if (typeof iterableRoot.entries !== 'function') return;

    try {
        for await (const [name] of iterableRoot.entries()) {
            if (name.startsWith(OPFS_FILE_PREFIX)) {
                try {
                    await root.removeEntry(name);
                } catch {
                    // best-effort cleanup (file may still be locked)
                }
            }
        }
    } catch {
        // best-effort cleanup
    }
}

async function tryCreateOpfsTarget(): Promise<{
    target: StreamTarget;
    opfs: OpfsResources;
} | null> {
    try {
        if (!globalThis.navigator?.storage?.getDirectory) return null;

        await runScheduledOpfsCleanup();

        const root = await navigator.storage.getDirectory();
        await cleanupStaleOpfsFiles(root);
        const fileName = `${OPFS_FILE_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`;
        const fileHandle = await root.getFileHandle(fileName, { create: true }) as WorkerFileSystemFileHandle;

        // Prefer createSyncAccessHandle in Dedicated Web Workers (supported on iOS Safari where createWritable is absent)
        if (typeof fileHandle.createSyncAccessHandle === 'function') {
            const syncHandle = await fileHandle.createSyncAccessHandle();
            syncHandle.truncate?.(0);
            const { writable, closeHandle } = createWritableFromSyncHandle(syncHandle);
            return {
                target: new StreamTarget(writable, { chunked: true }),
                opfs: {
                    fileHandle,
                    root,
                    closeHandle,
                },
            };
        }

        if (typeof fileHandle.createWritable !== 'function') {
            return null;
        }

        const writable = await fileHandle.createWritable({ keepExistingData: false });

        return {
            target: new StreamTarget(writable, { chunked: true }),
            opfs: {
                fileHandle,
                root,
                closeHandle: async () => {
                    await writable.close();
                },
            },
        };
    } catch {
        return null;
    }
}

async function finalizeOpfsBlob(opfs: OpfsResources): Promise<Blob> {
    try {
        await opfs.closeHandle();
    } catch {
        // handle may already be closed by StreamTarget finalize
    }

    const file = await opfs.fileHandle.getFile();
    await scheduleOpfsCleanup(opfs);

    return file;
}

export function createMuxer(): Muxer {
    return {
        async muxMp4(
            demuxed: DemuxedMedia,
            encodedChunks: EncodedVideoChunk[],
            decoderConfig: VideoDecoderConfig | undefined,
            meta: VideoMeta,
            onMuxProgress?: (percent: number) => void,
            rotation?: VideoRotation,
        ): Promise<Blob> {
            const muxWithMode = async (includeAudio: boolean): Promise<Blob> => {
                const output = new Output({
                    format: new Mp4OutputFormat(),
                    target: new BufferTarget(),
                });

                const videoCodec = decoderConfig?.codec || meta.codec || demuxed.videoTrack.codec;
                const videoSource = new EncodedVideoPacketSource(toMediabunnyVideoCodec(videoCodec) as any);
                // A fixed frameRate rounds variable-rate timestamps onto the same tick.
                if (rotation) {
                    output.addVideoTrack(videoSource, { rotation });
                } else {
                    output.addVideoTrack(videoSource);
                }

                let audioSource: EncodedAudioPacketSource | undefined;
                if (includeAudio && demuxed.audioTrack) {
                    audioSource = new EncodedAudioPacketSource(
                        toMediabunnyAudioCodec(demuxed.audioTrack.codec) as any,
                    );
                    output.addAudioTrack(audioSource);
                }

                await output.start();
                onMuxProgress?.(2);

                const totalUnits = encodedChunks.length
                    + ((includeAudio && demuxed.audioSamples.length) ? demuxed.audioSamples.length : 0);
                let doneUnits = 0;
                const reportUnitProgress = (): void => {
                    if (totalUnits <= 0) {
                        onMuxProgress?.(95);
                        return;
                    }
                    const unitsPercent = Math.min(95, Math.round((doneUnits / totalUnits) * 95));
                    onMuxProgress?.(unitsPercent);
                };

                let firstVideoPacket = true;
                for (const chunk of encodedChunks) {
                    const packet = EncodedPacket.fromEncodedChunk(chunk);
                    if (firstVideoPacket) {
                        await videoSource.add(packet, {
                            decoderConfig: decoderConfig,
                        });
                        firstVideoPacket = false;
                    } else {
                        await videoSource.add(packet);
                    }
                    doneUnits += 1;
                    reportUnitProgress();
                }

                if (audioSource && demuxed.audioSamples.length) {
                    let firstAudioPacket = true;
                    for (const sample of demuxed.audioSamples) {
                        const sanitizedTimestamp = sanitizeTimestampUs(sample.cts);
                        const sanitizedDuration = sanitizeDurationUs(sample.duration);
                        const chunk = new EncodedAudioChunk({
                            type: sample.is_rap ? 'key' : 'delta',
                            timestamp: sanitizedTimestamp,
                            duration: sanitizedDuration,
                            data: new Uint8Array(sample.data),
                        });
                        const packet = EncodedPacket.fromEncodedChunk(chunk);

                        if (firstAudioPacket) {
                            await audioSource.add(packet, {
                                decoderConfig: demuxed.audioTrack?.decoderConfig,
                            });
                            firstAudioPacket = false;
                        } else {
                            await audioSource.add(packet);
                        }
                        doneUnits += 1;
                        reportUnitProgress();
                    }
                }

                onMuxProgress?.(98);
                await output.finalize();
                onMuxProgress?.(100);

                const buffer = output.target.buffer;
                if (!buffer || buffer.byteLength === 0) {
                    throw new ProcessingError('Mediabunny mux produced empty output');
                }

                return new Blob([buffer], { type: 'video/mp4' });
            };

            try {
                return await muxWithMode(true);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                const isContainerError = /stco|isobmff|mux|container|track/i.test(message);
                if (!isContainerError || !demuxed.audioTrack) {
                    throw error;
                }

                console.warn('[mux] Audio+video mux failed, retrying video-only output', error);
                return await muxWithMode(false);
            }
        },

        async startStreamingMuxSession(
            demuxed: DemuxedMedia,
            meta: VideoMeta,
            abortSignal: AbortSignal,
            rotation?: VideoRotation,
        ): Promise<StreamingMuxSession> {
            const opfsResult = await tryCreateOpfsTarget();
            const useOpfs = opfsResult !== null;
            const opfs = opfsResult?.opfs;

            const output = new Output({
                format: new Mp4OutputFormat(),
                target: opfsResult?.target ?? new BufferTarget(),
            });

            const videoSource = new EncodedVideoPacketSource(
                toMediabunnyVideoCodec(meta.codec || demuxed.videoTrack.codec) as any,
            );
            // Preserve each encoded timestamp, including variable-rate iPhone footage.
            if (rotation) {
                output.addVideoTrack(videoSource, { rotation });
            } else {
                output.addVideoTrack(videoSource);
            }

            let audioSource: EncodedAudioPacketSource | undefined;
            if (demuxed.audioTrack) {
                audioSource = new EncodedAudioPacketSource(
                    toMediabunnyAudioCodec(demuxed.audioTrack.codec) as any,
                );
                output.addAudioTrack(audioSource);
            }

            let outputStarted = false;
            let startPromise: Promise<void> | null = null;

            const ensureStarted = async (): Promise<void> => {
                if (outputStarted) return;
                if (startPromise) return startPromise;

                startPromise = output.start().then(() => {
                    outputStarted = true;
                });
                return startPromise;
            };

            const VIDEO_BATCH_SIZE = 250;

            interface PendingChunk {
                chunk: EncodedVideoChunk;
                decoderConfig?: VideoDecoderConfig;
            }

            let pendingChunks: PendingChunk[] = [];
            let batchFlush: Promise<void> = Promise.resolve();
            let flushError: unknown;
            let isFirstVideoPacket = true;

            const processBatch = async (batch: PendingChunk[]): Promise<void> => {
                if (flushError) return;

                try {
                    await ensureStarted();

                    for (const item of batch) {
                        if (flushError) break;

                        const packet = EncodedPacket.fromEncodedChunk(item.chunk);

                        if (isFirstVideoPacket) {
                            if (item.decoderConfig) {
                                await videoSource.add(packet, { decoderConfig: item.decoderConfig });
                            } else {
                                await videoSource.add(packet);
                            }
                            isFirstVideoPacket = false;
                        } else {
                            await videoSource.add(packet);
                        }
                    }
                } catch (error) {
                    flushError = error;
                    if (!abortSignal.aborted) {
                        throw error;
                    }
                }
            };

            const enqueueVideoChunk = (chunk: EncodedVideoChunk, decoderConfig?: VideoDecoderConfig): void => {
                if (flushError) return;

                pendingChunks.push({ chunk, decoderConfig });

                if (pendingChunks.length >= VIDEO_BATCH_SIZE) {
                    const batch = pendingChunks;
                    pendingChunks = [];
                    batchFlush = batchFlush.then(() => processBatch(batch));
                }
            };

            const flushVideoQueue = async (): Promise<void> => {
                const remaining = pendingChunks;
                pendingChunks = [];
                if (remaining.length > 0) {
                    batchFlush = batchFlush.then(() => processBatch(remaining));
                }

                await batchFlush;

                if (flushError) {
                    throw new ProcessingError(
                        `Streaming mux failed while writing video packets: ${flushError instanceof Error ? flushError.message : String(flushError)}`,
                    );
                }
            };

            const finalize = async (
                audioSamples: Mp4Sample[],
                audioDecoderConfig?: AudioDecoderConfig,
                onProgress?: (percent: number) => void,
            ): Promise<Blob> => {
                await flushVideoQueue();
                onProgress?.(40);

                if (audioSource && audioSamples.length) {
                    await ensureStarted();
                    let firstAudioPacket = true;
                    let doneAudioPackets = 0;
                    for (const sample of audioSamples) {
                        const sanitizedTimestamp = sanitizeTimestampUs(sample.cts);
                        const sanitizedDuration = sanitizeDurationUs(sample.duration);
                        const chunk = new EncodedAudioChunk({
                            type: sample.is_rap ? 'key' : 'delta',
                            timestamp: sanitizedTimestamp,
                            duration: sanitizedDuration,
                            data: new Uint8Array(sample.data),
                        });
                        const packet = EncodedPacket.fromEncodedChunk(chunk);

                        if (firstAudioPacket) {
                            await audioSource.add(packet, {
                                decoderConfig: audioDecoderConfig,
                            });
                            firstAudioPacket = false;
                        } else {
                            await audioSource.add(packet);
                        }

                        doneAudioPackets += 1;
                        const audioProgress = 40 + Math.round((doneAudioPackets / audioSamples.length) * 50);
                        onProgress?.(Math.min(90, audioProgress));
                    }
                }

                onProgress?.(95);
                await output.finalize();
                onProgress?.(100);

                if (useOpfs && opfs) {
                    return await finalizeOpfsBlob(opfs);
                }

                const buffer = (output.target as BufferTarget).buffer;
                if (!buffer || buffer.byteLength === 0) {
                    throw new ProcessingError('Mediabunny mux produced empty output');
                }

                return new Blob([buffer], { type: 'video/mp4' });
            };

            return {
                enqueueVideoChunk,
                flushVideoQueue,
                finalize,
                opfsAvailable: useOpfs,
            };
        },
    };
}

function sanitizeTimestampUs(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.round(value));
}

function sanitizeDurationUs(value: number): number {
    if (!Number.isFinite(value)) return 1;
    return Math.max(1, Math.round(value));
}
