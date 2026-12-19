import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_FORMATS, BlobSource, Input } from 'mediabunny';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const VIDEO_PATH = path.resolve(THIS_DIR, 'fixtures/sample-3s.mp4');
const GPX_PATH = path.resolve(THIS_DIR, 'fixtures/test.gpx');

const HAS_FIXTURES = fs.existsSync(VIDEO_PATH) && fs.existsSync(GPX_PATH);
const RUN_REAL_PROCESSING = process.env.RUN_REAL_PROCESSING === '1';
const PAGES_BASE_PATH = process.env.PAGES_BASE_PATH || '/';
const APP_BASE_PATH = PAGES_BASE_PATH.endsWith('/') ? PAGES_BASE_PATH : `${PAGES_BASE_PATH}/`;

if (RUN_REAL_PROCESSING && !HAS_FIXTURES) {
    throw new Error('Required production processing fixtures are missing.');
}

async function processFixture(page: import('@playwright/test').Page): Promise<number[]> {
    await page.goto(APP_BASE_PATH, { waitUntil: 'domcontentloaded' });

    await page.getByTestId('video-upload').locator('input[type="file"]').setInputFiles(VIDEO_PATH);
    await page.getByTestId('gpx-upload').locator('input[type="file"]').setInputFiles(GPX_PATH);

    await expect(page.getByTestId('proceed-btn')).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId('proceed-btn').click();

    await expect(page).toHaveURL(/\/preview/, { timeout: 30_000 });
    await page.getByTestId('process-btn').click();
    await expect(page).toHaveURL(/\/processing/, { timeout: 30_000 });

    const complete = page.getByTestId('processing-complete');
    const error = page.getByTestId('processing-error');

    await Promise.race([
        complete.waitFor({ state: 'visible', timeout: 180_000 }),
        error.waitFor({ state: 'visible', timeout: 180_000 }),
    ]);

    if (await error.isVisible()) {
        const message = (await error.innerText()).trim();
        throw new Error(`Real video processing failed: ${message}`);
    }

    await page.getByRole('button', { name: /Go to result/i }).click();
    await expect(page).toHaveURL(/\/result/, { timeout: 30_000 });
    await expect(page.getByTestId('download-btn')).toBeVisible();
    await expect(page.getByTestId('result-video')).toBeVisible();

    return await page.evaluate(async () => {
        const video = document.querySelector('[data-testid="result-video"]') as HTMLVideoElement | null;
        if (!video?.src) return [];
        const response = await fetch(video.src);
        if (!response.ok) throw new Error(`Failed to fetch exported video: HTTP ${response.status}`);
        return Array.from(new Uint8Array(await response.arrayBuffer()));
    });
}

async function inspectMp4(bytes: number[]): Promise<{ videoCodec: string | null; audioCodec: string | null }> {
    const file = new File([Uint8Array.from(bytes)], 'result.mp4', { type: 'video/mp4' });
    const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
    try {
        const video = await input.getPrimaryVideoTrack();
        const audio = await input.getPrimaryAudioTrack();
        return {
            videoCodec: video ? await video.getCodec() : null,
            audioCodec: audio ? await audio.getCodec() : null,
        };
    } finally {
        const disposable = input as unknown as { [Symbol.dispose]?: () => void };
        disposable[Symbol.dispose]?.();
    }
}


test.describe('Real processing flow (chromium only)', () => {
    test.skip(!RUN_REAL_PROCESSING, 'Real media processing runs against the production Pages build.');

    test('production Pages: exports H.264/AAC video without cross-origin isolation', async ({ page }) => {
        test.setTimeout(240_000);

        const outputBytes = await processFixture(page);
        expect(await page.evaluate(() => window.crossOriginIsolated)).toBe(false);
        expect(outputBytes.length).toBeGreaterThan(1000);
        expect(await inspectMp4(outputBytes)).toEqual({ videoCodec: 'avc', audioCodec: 'aac' });
    });

    for (const isolated of [false, true]) {
        const mode = isolated ? 'threaded' : 'single-thread';
        test(`production Pages: transcodes with local ${mode} FFmpeg when CDNs are blocked`, async ({ page, baseURL }) => {
            test.setTimeout(240_000);
            const cores: string[] = [];
            page.context().on('response', response => {
                if (/ffmpeg-core[^/]*\.wasm$/.test(response.url())) cores.push(response.url());
            });

            // The decoder lives in the dedicated worker. A page init script cannot force its fallback.
            if (isolated) {
                await page.context().addCookies([{ name: 'testIsolation', value: '1', url: baseURL! }]);
            }
            await page.context().route('https://cdn.jsdelivr.net/npm/@ffmpeg/**', route => route.abort());
            await page.context().route('https://unpkg.com/@ffmpeg/**', route => route.abort());
            await page.context().route('**/videoProcessorWorker-*.js', async route => {
                const response = await route.fetch();
                const forceFallback = `{
                    const check = VideoDecoder.isConfigSupported.bind(VideoDecoder);
                    VideoDecoder.isConfigSupported = async config => {
                        VideoDecoder.isConfigSupported = check;
                        return { config, supported: false };
                    };
                }\n`;
                await route.fulfill({ response, body: forceFallback + await response.text() });
            });

            const outputBytes = await processFixture(page);
            expect(await page.evaluate(() => window.crossOriginIsolated)).toBe(isolated);
            expect(await inspectMp4(outputBytes)).toEqual({ videoCodec: 'avc', audioCodec: 'aac' });
            expect(cores.some(url => url.includes('/vendor/ffmpeg/'))).toBe(!isolated);
            expect(cores.some(url => url.includes('/assets/ffmpeg-core-'))).toBe(isolated);
        });
    }

});

test('manual sync adjustment controls should update offset state', async ({ page }) => {
    test.skip(!HAS_FIXTURES, 'Missing real processing fixtures.');
    test.setTimeout(90_000);

    await page.goto('/', { waitUntil: 'domcontentloaded' });

    await page.getByTestId('video-upload').locator('input[type="file"]').setInputFiles(VIDEO_PATH);
    await page.getByTestId('gpx-upload').locator('input[type="file"]').setInputFiles(GPX_PATH);

    await expect(page.getByTestId('proceed-btn')).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId('proceed-btn').click();

    await expect(page).toHaveURL(/\/preview/, { timeout: 30_000 });

    const syncRange = page.getByTestId('sync-range');
    await expect(syncRange).toBeVisible({ timeout: 30_000 });

    // Reproduce user flow: manual adjustment via sync controls.
    await page.getByTestId('sync-reset').click({ force: true });
    await expect(syncRange).toHaveValue('0');

    for (let i = 0; i < 3; i += 1) {
        await page.getByTestId('sync-plus1').click({ force: true });
    }

    await expect(syncRange).not.toHaveValue('1800');
    await expect(page.getByTestId('sync-slider')).toContainText(/manual/i);
    await expect(page.getByTestId('process-btn')).toBeVisible();
});

test('MP4 preserves variable presentation times in both muxers (chromium only)', async ({ page }) => {
    test.skip(!HAS_FIXTURES, 'Missing real processing fixtures.');
    await page.goto('/?e2e');
    const input = page.getByTestId('video-upload').locator('input[type="file"]');
    await input.setInputFiles(VIDEO_PATH);
    const results = await input.evaluate(async (element: HTMLInputElement) => {
        const { createDemuxer } = await import('/src/modules/demuxer.ts');
        const { createMuxer } = await import('/src/modules/muxer.ts');
        const demuxer = createDemuxer();
        const file = element.files![0]!;
        const media = await demuxer.demux(file);
        const { codec, description } = media.videoTrack;
        const key = media.videoSamples.find(sample => sample.is_rap)!;
        const video = { ...media, audioTrack: undefined, audioSamples: [] };
        const meta = { width: 640, height: 360, fps: 60, duration: 0.06, codec, fileName: file.name, fileSize: file.size };
        // At nominal 60 fps, the middle two samples would both round to 1/60 s.
        const chunks = [0, 16667, 24000, 40000].map(timestamp => new EncodedVideoChunk({
            type: 'key', timestamp, duration: 16000, data: key.data,
        }));
        const muxer = createMuxer();
        const config = { codec, description, codedWidth: meta.width, codedHeight: meta.height };
        const buffered = await muxer.muxMp4(video, chunks, config, meta);
        const stream = await muxer.startStreamingMuxSession(video, meta, new AbortController().signal);
        for (const chunk of chunks) stream.enqueueVideoChunk(chunk, config);
        await stream.flushVideoQueue();
        const streamed = await stream.finalize([]);
        return Promise.all([buffered, streamed].map(async blob => {
            const result = await demuxer.demux(new File([blob], 'result.mp4'));
            return result.videoSamples.map(sample => Math.round(sample.cts * 1000 / sample.timescale));
        }));
    });
    expect(results).toEqual([[0, 17, 24, 40], [0, 17, 24, 40]]);
});
