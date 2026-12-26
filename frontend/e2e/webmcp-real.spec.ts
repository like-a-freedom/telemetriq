import { test, expect } from '@playwright/test';
import type { Browser, Locator, Page, TestInfo } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_FORMATS, FilePathSource, Input } from 'mediabunny';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const VIDEO_PATH = path.resolve(THIS_DIR, 'fixtures/sample-3s.mp4');
const GPX_PATH = path.resolve(THIS_DIR, 'fixtures/test.gpx');

if (!fs.existsSync(VIDEO_PATH) || !fs.existsSync(GPX_PATH)) {
    throw new Error('Required WebMCP fixtures are missing: sample-3s.mp4 and test.gpx.');
}

const PAGES_BASE_PATH = process.env.PAGES_BASE_PATH || '/';
const APP_BASE_PATH = PAGES_BASE_PATH.endsWith('/') ? PAGES_BASE_PATH : `${PAGES_BASE_PATH}/`;

const EXPECTED_TOOLS = [
    'cancel_export',
    'configure_preview',
    'inspect_project',
    'list_overlay_templates',
    'open_preview',
    'prepare_download',
    'start_export',
];
const AGENT_INPUTS = {
    video: '[data-agent-input="video"]',
    gpx: '[data-agent-input="gpx"]',
};

interface ToolObject {
    name: string;
}

interface ModelContext {
    getTools(): Promise<ToolObject[]>;
    executeTool(tool: ToolObject, input: unknown): Promise<unknown>;
}

interface ToolResult {
    ok: boolean;
    code?: string;
    next?: string;
}

interface FileSlotInspection {
    status?: string;
    code?: string;
    durationSeconds?: number;
    width?: number;
    height?: number;
    trackSeconds?: number;
}

interface SyncInspection {
    mode: string;
    offsetSeconds: number;
    autoSynced: boolean;
    hasWarning: boolean;
    hasError: boolean;
    coverageSeconds: number;
}

interface Inspection extends ToolResult {
    phase?: string;
    revision?: string;
    video?: FileSlotInspection;
    gpx?: FileSlotInspection;
    inputs?: { video: string; gpx: string };
    overlay?: { templateId: string; metrics: string[] };
    present?: string[];
    missing?: string[];
    sync?: SyncInspection;
    jobId?: string;
    requestId?: string;
    percent?: number;
    bytes?: number;
    mime?: string;
    changed?: boolean;
}

interface TemplateCatalogue extends ToolResult {
    templates: Array<{
        id: string;
        name: string;
        description: string;
        supported: string[];
        required: string[];
        supportsPosition: boolean;
    }>;
}

interface DownloadReceipt extends ToolResult {
    jobId?: string;
    selector?: string;
    bytes?: number;
    mime?: string;
}

interface FrameStats {
    total: number;
    differing: number;
    differingPct: number;
    meanAbs: number;
}

interface FrameComparison {
    dimensions: {
        agent: [number, number];
        ui: [number, number];
        original: [number, number];
    };
    agentVsUi: { full: FrameStats; overlayRegion: FrameStats };
    agentVsOriginal: { full: FrameStats; overlayRegion: FrameStats };
}

async function discoverToolNames(page: Page): Promise<string[]> {
    return page.evaluate(async () => {
        const doc = document as Document & { modelContext?: ModelContext };
        if (!doc.modelContext) {
            throw new Error(
                'WebMCP is unavailable: document.modelContext is missing. '
                + 'Build with VITE_WEBMCP=true and launch Chromium with --enable-blink-features=WebMCP.',
            );
        }
        const tools = await doc.modelContext.getTools();
        return tools.map((tool) => tool.name).sort();
    });
}

async function callTool<T = ToolResult>(
    page: Page,
    name: string,
    input: Record<string, unknown> = {},
): Promise<T> {
    return page.evaluate(async ({ name, input }) => {
        const doc = document as Document & { modelContext?: ModelContext };
        const modelContext = doc.modelContext;
        if (!modelContext) {
            throw new Error('WebMCP is unavailable: document.modelContext is missing.');
        }
        const tools = await modelContext.getTools();
        const tool = tools.find((candidate) => candidate.name === name);
        if (!tool) {
            throw new Error(`WebMCP tool is not registered: ${name}`);
        }
        const raw = await modelContext.executeTool(tool, input);
        return (typeof raw === 'string' ? JSON.parse(raw) : raw) as T;
    }, { name, input });
}

async function pollInspection(
    page: Page,
    predicate: (inspection: Inspection) => boolean,
    label: string,
    timeoutMs = 30_000,
    intervalMs = 250,
): Promise<Inspection> {
    const deadline = Date.now() + timeoutMs;
    let last: Inspection | null = null;
    while (Date.now() < deadline) {
        last = await callTool<Inspection>(page, 'inspect_project');
        if (predicate(last)) return last;
        await page.waitForTimeout(intervalMs);
    }
    throw new Error(`${label} timed out. Last inspection: ${JSON.stringify(last)}`);
}

async function pollJob(page: Page, jobId: string, timeoutMs = 180_000): Promise<Inspection> {
    const deadline = Date.now() + timeoutMs;
    let last: Inspection | null = null;
    while (Date.now() < deadline) {
        last = await callTool<Inspection>(page, 'inspect_project', { jobId });
        if (last.phase === 'ready' || last.phase === 'cancelled') return last;
        if (last.phase === 'failed') {
            throw new Error(`Export job failed: ${JSON.stringify({ code: last.code, next: last.next })}`);
        }
        await page.waitForTimeout(1000);
    }
    throw new Error(`Export job did not finish in time. Last inspection: ${JSON.stringify(last)}`);
}

async function openPreview(page: Page, revision: string): Promise<Inspection> {
    const opened = await callTool<ToolResult>(page, 'open_preview', { revision });
    expect(opened).toEqual({ ok: true, phase: 'opening' });
    return pollInspection(page, (inspection) => inspection.phase === 'preview', 'Preview setup');
}

async function loadFixturesThroughAgent(page: Page): Promise<Inspection> {
    const upload = await callTool<Inspection>(page, 'inspect_project');
    expect(upload).toMatchObject({ ok: true, phase: 'upload' });
    expect(upload.inputs).toEqual(AGENT_INPUTS);
    expect(upload.video?.status).toBe('empty');
    expect(upload.gpx?.status).toBe('empty');

    await page.setInputFiles(upload.inputs!.video, VIDEO_PATH);
    await page.setInputFiles(upload.inputs!.gpx, GPX_PATH);

    const ready = await pollInspection(
        page,
        (inspection) => inspection.video?.status === 'valid' && inspection.gpx?.status === 'valid',
        'Fixture upload',
    );
    expect(ready.video).toMatchObject({ durationSeconds: 3, width: 640, height: 360 });
    expect(ready.gpx?.trackSeconds).toBe(3);
    return ready;
}

function metricRow(page: Page, title: string): Locator {
    return page.getByRole('checkbox', { name: new RegExp(`^${title}`) });
}

async function inspectMp4(filePath: string): Promise<{
    videoCodec: string | null;
    audioCodec: string | null;
    width: number | null;
    height: number | null;
    duration: number | null;
}> {
    const input = new Input({ formats: ALL_FORMATS, source: new FilePathSource(filePath) });
    try {
        const video = await input.getPrimaryVideoTrack();
        const audio = await input.getPrimaryAudioTrack();
        return {
            videoCodec: video ? await video.getCodec() : null,
            audioCodec: audio ? await audio.getCodec() : null,
            width: video ? await video.getDisplayWidth() : null,
            height: video ? await video.getDisplayHeight() : null,
            duration: video ? await video.computeDuration() : null,
        };
    } finally {
        const disposable = input as unknown as { [Symbol.dispose]?: () => void };
        disposable[Symbol.dispose]?.();
    }
}

async function runUiOnlyExport(
    browser: Browser,
    testInfo: TestInfo,
): Promise<{ page: Page; resultBase64: string }> {
    const context = await browser.newContext();
    const ui = await context.newPage();
    await ui.goto(APP_BASE_PATH, { waitUntil: 'domcontentloaded' });

    await ui.setInputFiles('[data-testid="video-upload"] input[type="file"]', VIDEO_PATH);
    await ui.setInputFiles('[data-testid="gpx-upload"] input[type="file"]', GPX_PATH);
    await expect(ui.getByTestId('proceed-btn')).toBeEnabled({ timeout: 30_000 });
    await ui.getByTestId('proceed-btn').click();
    await expect(ui).toHaveURL(/\/preview/);
    await expect(ui.getByTestId('process-btn')).toBeVisible();

    // Same settings as the agent run: Horizon, heart rate + distance, offset 0.
    await expect(ui.locator('#template-select')).toHaveValue('horizon');
    await expect(ui.getByTestId('sync-slider')).toContainText(
        /without GPS or the video start time/i,
        { timeout: 30_000 },
    );
    await metricRow(ui, 'Pace').uncheck();
    await metricRow(ui, 'Time').uncheck();
    await expect(metricRow(ui, 'Heart rate')).toBeChecked();
    await expect(metricRow(ui, 'Distance')).toBeChecked();
    await ui.getByTestId('sync-reset').click();
    await expect(ui.getByTestId('sync-slider')).toContainText(/Manual/i);

    await ui.getByTestId('process-btn').click();
    await expect(ui).toHaveURL(/\/processing/);
    const complete = ui.getByTestId('processing-complete');
    const error = ui.getByTestId('processing-error');
    await Promise.race([
        complete.waitFor({ state: 'visible', timeout: 180_000 }),
        error.waitFor({ state: 'visible', timeout: 180_000 }),
    ]);
    if (await error.isVisible()) {
        throw new Error(`UI export failed: ${(await error.innerText()).trim()}`);
    }
    await ui.getByRole('button', { name: /Go to result/i }).click();
    await expect(ui).toHaveURL(/\/result/);
    await expect(ui.getByTestId('result-video')).toBeVisible();

    const resultBase64 = await ui.evaluate(async () => {
        const video = document.querySelector<HTMLVideoElement>('[data-testid="result-video"]');
        if (!video?.src) throw new Error('Result video source is missing.');
        const response = await fetch(video.src);
        if (!response.ok) throw new Error(`Result video fetch failed: HTTP ${response.status}`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        }
        return btoa(binary);
    });
    testInfo.annotations.push({ type: 'ui-export', description: `${resultBase64.length} base64 chars` });
    return { page: ui, resultBase64 };
}

async function compareFrames(
    page: Page,
    sources: { agentBase64: string; uiBase64: string; originalBase64: string },
): Promise<FrameComparison> {
    return page.evaluate(async ({ agentBase64, uiBase64, originalBase64 }) => {
        type Pixels = { width: number; height: number; data: Uint8ClampedArray };

        const fromBase64 = (base64: string) => {
            const binary = atob(base64);
            const bytes = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index += 1) {
                bytes[index] = binary.charCodeAt(index);
            }
            return new Blob([bytes], { type: 'video/mp4' });
        };

        const decodeFrame = async (base64: string): Promise<Pixels> => {
            const url = URL.createObjectURL(fromBase64(base64));
            try {
                const video = document.createElement('video');
                video.muted = true;
                video.src = url;
                await new Promise<void>((resolve, reject) => {
                    video.addEventListener('loadedmetadata', () => resolve(), { once: true });
                    video.addEventListener(
                        'error',
                        () => reject(new Error('Failed to load MP4 for frame comparison.')),
                        { once: true },
                    );
                });
                video.currentTime = 1;
                await new Promise<void>((resolve) => {
                    video.addEventListener('seeked', () => resolve(), { once: true });
                });
                const canvas = document.createElement('canvas');
                canvas.width = video.videoWidth;
                canvas.height = video.videoHeight;
                const context = canvas.getContext('2d');
                if (!context) throw new Error('2D canvas context is unavailable.');
                context.drawImage(video, 0, 0);
                const image = context.getImageData(0, 0, canvas.width, canvas.height);
                return { width: image.width, height: image.height, data: image.data };
            } finally {
                URL.revokeObjectURL(url);
            }
        };

        const stats = (a: Pixels, b: Pixels, fromY: number) => {
            let differing = 0;
            let sumAbs = 0;
            let total = 0;
            for (let y = fromY; y < a.height; y += 1) {
                for (let x = 0; x < a.width; x += 1) {
                    const index = (y * a.width + x) * 4;
                    const delta = Math.abs(a.data[index] - b.data[index])
                        + Math.abs(a.data[index + 1] - b.data[index + 1])
                        + Math.abs(a.data[index + 2] - b.data[index + 2]);
                    total += 1;
                    sumAbs += delta;
                    if (delta > 24) differing += 1;
                }
            }
            return {
                total,
                differing,
                differingPct: (differing / total) * 100,
                meanAbs: sumAbs / total,
            };
        };

        const [agent, ui, original] = await Promise.all([
            decodeFrame(agentBase64),
            decodeFrame(uiBase64),
            decodeFrame(originalBase64),
        ]);
        const overlayStart = Math.floor(agent.height * (2 / 3));
        const dims = (pixels: Pixels): [number, number] => [pixels.width, pixels.height];
        return {
            dimensions: {
                agent: dims(agent),
                ui: dims(ui),
                original: dims(original),
            },
            agentVsUi: {
                full: stats(agent, ui, 0),
                overlayRegion: stats(agent, ui, overlayStart),
            },
            agentVsOriginal: {
                full: stats(agent, original, 0),
                overlayRegion: stats(agent, original, overlayStart),
            },
        };
    }, sources);
}

test.describe('Direct WebMCP export', () => {
    test('discovers page tools and delivers a verified MP4', async ({ page, browser }, testInfo) => {
        test.setTimeout(240_000);

        await page.goto(APP_BASE_PATH, { waitUntil: 'domcontentloaded' });
        await expect.poll(() => discoverToolNames(page), { timeout: 30_000 }).toEqual(EXPECTED_TOOLS);

        const upload = await loadFixturesThroughAgent(page);
        const templates = await callTool<TemplateCatalogue>(page, 'list_overlay_templates');
        expect(templates.ok).toBe(true);
        expect(templates.templates.find((template) => template.id === 'horizon')).toMatchObject({
            name: 'Horizon',
            supportsPosition: false,
        });
        expect(templates.templates.find((template) => template.id === 'horizon')?.supported)
            .toEqual(expect.arrayContaining(['hr', 'distance']));

        const preview = await openPreview(page, upload.revision!);
        // The fixture video has no trustworthy creation time: auto-sync reports it.
        expect(preview.sync).toMatchObject({ mode: 'auto', hasError: true, hasWarning: true });
        await expect(page.getByTestId('sync-slider')).toContainText(
            /without GPS or the video start time/i,
        );

        const configured = await callTool<Inspection>(page, 'configure_preview', {
            revision: preview.revision,
            overlay: { templateId: 'horizon', metrics: ['hr', 'distance'] },
            sync: { mode: 'offset', offsetSeconds: 0 },
        });
        expect(configured).toMatchObject({ ok: true, changed: true, phase: 'preview' });
        expect(configured.revision).not.toBe(preview.revision);
        expect(configured.overlay).toEqual({ templateId: 'horizon', metrics: ['hr', 'distance'] });
        expect(configured.sync).toMatchObject({
            mode: 'manual',
            offsetSeconds: 0,
            hasWarning: false,
            hasError: false,
            coverageSeconds: 3,
        });

        // The normal preview reflects the same configuration.
        await expect(page.locator('#template-select')).toHaveValue('horizon');
        await expect(metricRow(page, 'Heart rate')).toBeChecked();
        await expect(metricRow(page, 'Pace')).not.toBeChecked();
        await expect(metricRow(page, 'Distance')).toBeChecked();
        await expect(metricRow(page, 'Time')).not.toBeChecked();
        await expect(page.getByTestId('sync-slider')).toContainText(/Manual/i);
        await expect(page.getByTestId('sync-slider')).toContainText(/0s/);

        const started = await callTool<Inspection>(page, 'start_export', {
            revision: configured.revision,
            requestId: 'acceptance-run-01',
        });
        expect(started).toMatchObject({ ok: true, phase: 'starting' });
        expect(typeof started.jobId).toBe('string');

        const replayed = await callTool<Inspection>(page, 'start_export', {
            revision: configured.revision,
            requestId: 'acceptance-run-01',
        });
        expect(replayed).toMatchObject({ ok: true, jobId: started.jobId, phase: 'starting' });

        const jobId = started.jobId!;
        const ready = await pollJob(page, jobId);
        expect(ready).toMatchObject({
            ok: true,
            phase: 'ready',
            jobId,
            requestId: 'acceptance-run-01',
            mime: 'video/mp4',
        });
        expect(ready.bytes).toBeGreaterThan(1000);

        const prepared = await callTool<DownloadReceipt>(page, 'prepare_download', { jobId });
        expect(prepared).toMatchObject({
            ok: true,
            jobId,
            mime: 'video/mp4',
            selector: `[data-agent-download="${jobId}"]`,
        });
        expect(prepared.bytes).toBe(ready.bytes);
        const anchor = page.locator(prepared.selector!);
        await expect(anchor).toBeVisible();
        await expect(anchor).toHaveAttribute('download', `telemetriq-${jobId}.mp4`);
        await expect(anchor).toHaveAttribute('href', /^blob:/);
        expect(await callTool<DownloadReceipt>(page, 'prepare_download', { jobId })).toEqual(prepared);

        const savedPath = testInfo.outputPath(`agent-${jobId}.mp4`);
        fs.mkdirSync(path.dirname(savedPath), { recursive: true });
        const downloadPromise = page.waitForEvent('download', { timeout: 30_000 });
        await page.click(prepared.selector!);
        const download = await downloadPromise;
        await download.saveAs(savedPath);

        const saved = fs.readFileSync(savedPath);
        expect(saved.length).toBe(ready.bytes);
        const resultBase64 = await page.evaluate(async (selector) => {
            const anchor = document.querySelector<HTMLAnchorElement>(selector);
            if (!anchor?.href) throw new Error('Agent download anchor is missing.');
            const response = await fetch(anchor.href);
            if (!response.ok) throw new Error(`Result Blob fetch failed: HTTP ${response.status}`);
            const bytes = new Uint8Array(await response.arrayBuffer());
            let binary = '';
            for (let offset = 0; offset < bytes.length; offset += 0x8000) {
                binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
            }
            return btoa(binary);
        }, prepared.selector!);
        expect(Buffer.compare(saved, Buffer.from(resultBase64, 'base64'))).toBe(0);

        const media = await inspectMp4(savedPath);
        expect(media).toMatchObject({ videoCodec: 'avc', audioCodec: 'aac', width: 640, height: 360 });
        expect(media.duration).not.toBeNull();
        expect(Math.abs(media.duration! - 3)).toBeLessThanOrEqual(1 / 30);

        await page.getByTestId('start-over-btn').click();
        await expect(page.getByTestId('start-over-btn')).toHaveCount(0);
        expect(await callTool<DownloadReceipt>(page, 'prepare_download', { jobId }))
            .toMatchObject({ ok: false, code: 'JOB_EXPIRED' });
        expect(await callTool<Inspection>(page, 'start_export', {
            revision: configured.revision,
            requestId: 'acceptance-run-01',
        })).toMatchObject({ ok: false, code: 'JOB_EXPIRED' });

        // Same-browser control: identical settings through ordinary UI controls.
        const uiRun = await runUiOnlyExport(browser, testInfo);
        try {
            const comparison = await compareFrames(uiRun.page, {
                agentBase64: saved.toString('base64'),
                uiBase64: uiRun.resultBase64,
                originalBase64: fs.readFileSync(VIDEO_PATH).toString('base64'),
            });
            await testInfo.attach('frame-comparison.json', {
                body: JSON.stringify(comparison, null, 2),
                contentType: 'application/json',
            });

            expect(comparison.dimensions).toEqual({
                agent: [640, 360],
                ui: [640, 360],
                original: [640, 360],
            });
            expect(comparison.agentVsUi.full.differingPct).toBeLessThan(1);
            expect(comparison.agentVsUi.full.meanAbs).toBeLessThan(1);
            expect(comparison.agentVsOriginal.overlayRegion.differingPct).toBeGreaterThan(5);
        } finally {
            await uiRun.page.context().close();
        }
    });

    test('cancels a starting export without exposing a result', async ({ page }) => {
        test.setTimeout(120_000);

        await page.goto(APP_BASE_PATH, { waitUntil: 'domcontentloaded' });
        await expect.poll(() => discoverToolNames(page), { timeout: 30_000 }).toEqual(EXPECTED_TOOLS);

        const upload = await loadFixturesThroughAgent(page);
        const preview = await openPreview(page, upload.revision!);
        const configured = await callTool<Inspection>(page, 'configure_preview', {
            revision: preview.revision,
            overlay: { templateId: 'horizon', metrics: ['hr', 'distance'] },
            sync: { mode: 'offset', offsetSeconds: 0 },
        });
        expect(configured).toMatchObject({ ok: true, changed: true });

        const started = await callTool<Inspection>(page, 'start_export', {
            revision: configured.revision,
            requestId: 'cancel-run-01',
        });
        expect(started).toMatchObject({ ok: true, phase: 'starting' });
        expect(typeof started.jobId).toBe('string');

        const cancelled = await callTool<Inspection>(page, 'cancel_export', {
            jobId: started.jobId,
        });
        expect(cancelled).toMatchObject({ ok: true, jobId: started.jobId });
        expect(['cancelling', 'cancelled']).toContain(cancelled.phase);

        const finished = await pollJob(page, started.jobId!, 60_000);
        expect(finished.phase).toBe('cancelled');
        expect(finished.bytes).toBeUndefined();
        await expect(page).toHaveURL(/\/preview/);
        await expect(page.locator('[data-agent-download]')).toHaveCount(0);
    });
});
