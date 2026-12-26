import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { mount } from '@vue/test-utils';
import type { GpxData, VideoMeta } from '../core/types';

interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
}

const pending = vi.hoisted(() => ({
    video: new Map<string, Deferred<VideoMeta>>(),
    gpx: new Map<string, Deferred<GpxData>>(),
}));

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

vi.mock('../modules/fileValidation', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../modules/fileValidation')>();
    return {
        ...actual,
        extractVideoMeta: (file: File) => {
            const d = deferred<VideoMeta>();
            pending.video.set(file.name, d);
            return d.promise;
        },
    };
});

vi.mock('../modules/gpxParser', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../modules/gpxParser')>();
    return {
        ...actual,
        readAndParseGpx: (file: File) => {
            const d = deferred<GpxData>();
            pending.gpx.set(file.name, d);
            return d.promise;
        },
    };
});

import { useFilesStore } from '../stores/filesStore';
import UploadZone from '../components/UploadZone.vue';

function videoMetaFor(file: File, duration = 10): VideoMeta {
    return {
        duration,
        width: 640,
        height: 360,
        fps: 30,
        codec: 'avc1.640028',
        fileName: file.name,
        fileSize: file.size,
    };
}

function gpxDataFor(name: string): GpxData {
    return {
        name,
        points: [
            { lat: 0, lon: 0, time: new Date(0) },
            { lat: 0.001, lon: 0, time: new Date(60_000) },
        ],
        metadata: {},
    };
}

function videoFile(name: string): File {
    return new File([new ArrayBuffer(16)], name, { type: 'video/mp4' });
}

function gpxFile(name: string): File {
    return new File(['<gpx/>'], name, { type: 'application/gpx+xml' });
}

describe('filesStore race safety and file statuses', () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        pending.video.clear();
        pending.gpx.clear();
    });

    it('last file selection wins when parses settle in reverse order', async () => {
        const store = useFilesStore();
        const first = videoFile('first.mp4');
        const second = videoFile('second.mp4');

        const firstLoad = store.setVideoFile(first);
        const secondLoad = store.setVideoFile(second);

        expect(store.videoFileStatus).toBe('loading');
        expect(store.isReady).toBe(false);

        pending.video.get('second.mp4')!.resolve(videoMetaFor(second, 22));
        await secondLoad;

        pending.video.get('first.mp4')!.resolve(videoMetaFor(first, 11));
        await firstLoad;

        expect(store.videoFile?.name).toBe('second.mp4');
        expect(store.videoMeta?.duration).toBe(22);
        expect(store.isLoadingVideo).toBe(false);
        expect(store.videoFileStatus).toBe('valid');
    });

    it('removal beats a pending parse', async () => {
        const store = useFilesStore();
        const file = gpxFile('track.gpx');

        const load = store.setGpxFile(file);
        expect(store.gpxFileStatus).toBe('loading');

        store.removeGpx();
        pending.gpx.get('track.gpx')!.resolve(gpxDataFor('late'));
        await load;

        expect(store.gpxFile).toBeNull();
        expect(store.gpxData).toBeNull();
        expect(store.isLoadingGpx).toBe(false);
        expect(store.gpxFileStatus).toBe('empty');
    });

    it('invalid replacement invalidates a ready pair', async () => {
        const store = useFilesStore();

        const videoLoad = store.setVideoFile(videoFile('ok.mp4'));
        pending.video.get('ok.mp4')!.resolve(videoMetaFor(videoFile('ok.mp4')));
        await videoLoad;
        const gpxLoad = store.setGpxFile(gpxFile('ok.gpx'));
        pending.gpx.get('ok.gpx')!.resolve(gpxDataFor('ok'));
        await gpxLoad;

        expect(store.isReady).toBe(true);
        expect(store.videoFileStatus).toBe('valid');
        expect(store.gpxFileStatus).toBe('valid');

        await store.setVideoFile(new File([], 'bad.avi'));

        expect(store.hasVideo).toBe(false);
        expect(store.isReady).toBe(false);
        expect(store.videoFileStatus).toBe('invalid');
        expect(store.gpxFileStatus).toBe('valid');
        expect(store.videoError).not.toBeNull();
    });

    it('a rejected parse marks only its slot invalid', async () => {
        const store = useFilesStore();

        const load = store.setGpxFile(gpxFile('broken.gpx'));
        pending.gpx.get('broken.gpx')!.reject(new Error('malformed canary'));
        await load;

        expect(store.gpxFileStatus).toBe('invalid');
        expect(store.gpxError).not.toBeNull();
        expect(store.videoFileStatus).toBe('empty');
        expect(store.videoError).toBeNull();
    });

    it('reset during a pending parse leaves both slots empty', async () => {
        const store = useFilesStore();

        const load = store.setVideoFile(videoFile('pending.mp4'));
        store.reset();
        pending.video.get('pending.mp4')!.resolve(videoMetaFor(videoFile('pending.mp4')));
        await load;

        expect(store.videoFile).toBeNull();
        expect(store.videoFileStatus).toBe('empty');
        expect(store.isLoadingVideo).toBe(false);
    });
});

describe('UploadZone agent input binding', () => {
    it('binds data-agent-input and the accessible name on the real file input', () => {
        const wrapper = mount(UploadZone, {
            props: {
                accept: 'video/mp4,.mp4',
                title: 'Upload video',
                subtitle: 'MP4',
                icon: '🎬',
                agentInput: 'video',
                agentLabel: 'Video file',
            },
        });

        const input = wrapper.get('input[type="file"]');
        expect(input.attributes('data-agent-input')).toBe('video');
        expect(input.attributes('aria-label')).toBe('Video file');
        expect(input.attributes('data-testid')).toBe('file-input');
    });

    it('omits agent attributes when not provided', () => {
        const wrapper = mount(UploadZone, {
            props: {
                accept: '.gpx',
                title: 'Upload GPX',
                subtitle: 'GPX',
                icon: '📍',
            },
        });

        const input = wrapper.get('input[type="file"]');
        expect(input.attributes('data-agent-input')).toBeUndefined();
        expect(input.attributes('aria-label')).toBeUndefined();
    });
});
