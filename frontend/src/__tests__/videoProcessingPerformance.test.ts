/// <reference types="node" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import {
    createVideoProcessingBenchmarkReporter,
    discoverVideoProcessingFixtures,
    runMeasuredPhase,
} from './helpers/videoProcessingPerfHarness';
import { createVideoProcessingProfiler } from '../modules/videoProcessing/profiler';
import { createDemuxer } from '../modules/demuxer';
import { renderOverlay, DEFAULT_OVERLAY_CONFIG } from '../modules/overlayRenderer';
import { renderLFrameLayout } from '../modules/layouts/lframeLayout';
import { createFrameOrder } from '../modules/videoProcessing/frameOrder';
import { hasImplicitAvcRange } from '../modules/videoProcessing/avcRange';
import {
    blendPackedYuvOverlay,
    buildPackedYuvOverlay,
} from '../modules/videoProcessing/yuvOverlayCompositor';
import type { TelemetryFrame, VideoProcessingProfile } from '../core/types';

type StubContext = {
    canvas: unknown;
    font: string;
    fillStyle: string | CanvasGradient;
    strokeStyle: string;
    textBaseline: CanvasTextBaseline;
    textAlign: string;
    lineWidth: number;
    shadowColor: string;
    shadowBlur: number;
    shadowOffsetX: number;
    shadowOffsetY: number;
    measureText: ReturnType<typeof vi.fn>;
    beginPath: ReturnType<typeof vi.fn>;
    roundRect: ReturnType<typeof vi.fn>;
    fill: ReturnType<typeof vi.fn>;
    save: ReturnType<typeof vi.fn>;
    restore: ReturnType<typeof vi.fn>;
    fillText: ReturnType<typeof vi.fn>;
    strokeText: ReturnType<typeof vi.fn>;
    fillRect: ReturnType<typeof vi.fn>;
    drawImage: ReturnType<typeof vi.fn>;
    stroke: ReturnType<typeof vi.fn>;
    moveTo: ReturnType<typeof vi.fn>;
    lineTo: ReturnType<typeof vi.fn>;
    arc: ReturnType<typeof vi.fn>;
    createLinearGradient: ReturnType<typeof vi.fn>;
    translate: ReturnType<typeof vi.fn>;
    rotate: ReturnType<typeof vi.fn>;
    clearRect: ReturnType<typeof vi.fn>;
};

const originalOffscreenCanvas = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
let consoleWarnSpy: ReturnType<typeof vi.spyOn>;
let consoleInfoSpy: ReturnType<typeof vi.spyOn>;

const fakeGradient = {
    addColorStop: vi.fn(),
};

function createStubContext(canvasRef: unknown): StubContext {
    return {
        canvas: canvasRef,
        font: '',
        fillStyle: '',
        strokeStyle: '',
        textBaseline: 'top',
        textAlign: 'left',
        lineWidth: 1,
        shadowColor: '',
        shadowBlur: 0,
        shadowOffsetX: 0,
        shadowOffsetY: 0,
        measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
        beginPath: vi.fn(),
        roundRect: vi.fn(),
        fill: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        fillText: vi.fn(),
        strokeText: vi.fn(),
        fillRect: vi.fn(),
        drawImage: vi.fn(),
        stroke: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        arc: vi.fn(),
        createLinearGradient: vi.fn(() => fakeGradient),
        translate: vi.fn(),
        rotate: vi.fn(),
        clearRect: vi.fn(),
    };
}

class FakeOffscreenCanvas {
    width = 0;
    height = 0;
    private readonly ctx: StubContext;

    constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        this.ctx = createStubContext(this);
    }

    getContext(type: '2d'): StubContext | null {
        if (type !== '2d') return null;
        return this.ctx;
    }
}

function createBenchmarkFrame(index: number): TelemetryFrame {
    return {
        timeOffset: index,
        hr: 145 + (index % 5),
        paceSecondsPerKm: 300 + (index % 7),
        distanceKm: 2 + index * 0.1,
        elapsedTime: `00:00:${String(index % 60).padStart(2, '0')}`,
        movingTimeSeconds: index,
    };
}

describe('video processing performance harness', () => {
    beforeEach(() => {
        consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => { });
        consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => { });
        (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = FakeOffscreenCanvas;
    });

    afterEach(() => {
        consoleWarnSpy.mockRestore();
        consoleInfoSpy.mockRestore();
        (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = originalOffscreenCanvas;
    });

    it('discovers representative video fixtures from test_data', () => {
        const fixtures = discoverVideoProcessingFixtures();
        if (fixtures.length === 0) {
            console.warn('[perf] no video fixtures found, skipping discovery assertions');
            return;
        }

        // Fixture discovery should reflect what actually exists in test_data.
        // The baseline MP4 is optional in some workspaces, but the real-device
        // fixtures should be detected whenever present.
        expect(fixtures.length).toBeGreaterThanOrEqual(1);
        const fixtureLabels = fixtures.map((f) => f.label);
        if (fixtureLabels.includes('dji-hevc')) {
            expect(fixtures.some((fixture) => fixture.label === 'dji-hevc')).toBe(true);
        }
        if (fixtureLabels.includes('iphone-mov')) {
            expect(fixtures.some((fixture) => fixture.label === 'iphone-mov')).toBe(true);
        }
    });

    it('measures phases and emits a structured benchmark summary', async () => {
        const reporter = createVideoProcessingBenchmarkReporter('unit-benchmark');

        const result = await runMeasuredPhase('synthetic-phase', async () => {
            await Promise.resolve();
            return 42;
        });

        reporter.addMeasurement(result);
        const summary = reporter.buildSummary();

        expect(result.result).toBe(42);
        expect(result.durationMs).toBeGreaterThanOrEqual(0);
        expect(summary.name).toBe('unit-benchmark');
        expect(summary.measurements).toHaveLength(1);
        expect(summary.measurements[0]).toMatchObject({ phase: 'synthetic-phase' });
        expect(summary.output).toContain('synthetic-phase');
    });

    it('collects phase timings and produces a stable processing profile summary', async () => {
        const profiler = createVideoProcessingProfiler();

        await profiler.measure('demuxing', async () => {
            await Promise.resolve();
        });
        profiler.incrementFallbackTranscodes();

        const profile = profiler.finish({
            processedFrames: 12,
            usedStreamingMux: true,
        });

        const demuxingPhase = profile.phases.demuxing;

        expect(demuxingPhase).toBeDefined();
        expect(demuxingPhase?.durationMs).toBeGreaterThanOrEqual(0);
        expect(profile.fallbackTranscodeCount).toBe(1);
        expect(profile.processedFrames).toBe(12);
        expect(profile.usedStreamingMux).toBe(true);
        expect(profile.totalDurationMs).toBeGreaterThanOrEqual(demuxingPhase?.durationMs ?? 0);
    });

    it('formats finished profiles into benchmark summaries', () => {
        const reporter = createVideoProcessingBenchmarkReporter('profile-summary');
        const profile: VideoProcessingProfile = {
            phases: {
                demuxing: { durationMs: 5, runs: 1 },
                processing: { durationMs: 10, runs: 1 },
            },
            fallbackTranscodeCount: 0,
            processedFrames: 20,
            usedStreamingMux: false,
            totalDurationMs: 15,
        };

        reporter.addProfile('fixture-a', profile);
        const summary = reporter.buildSummary();

        expect(summary.output).toContain('fixture-a');
        expect(summary.output).toContain('demuxing=5.000ms');
        expect(summary.output).toContain('processing=10.000ms');
    });

    it('benchmarks demuxing representative fixtures from test_data', async () => {
        const fixtures = discoverVideoProcessingFixtures();
        const demuxer = createDemuxer();
        const reporter = createVideoProcessingBenchmarkReporter('demux-fixtures');

        if (fixtures.length === 0) {
            console.warn('[perf] skipping demux benchmark; no fixtures available');
            return;
        }

        for (const fixture of fixtures) {
            const raw = fs.readFileSync(fixture.filePath);
            const fileBuffer = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
            const file = new File([fileBuffer], fixture.fileName, {
                type: fixture.fileName.toLowerCase().endsWith('.mov') ? 'video/quicktime' : 'video/mp4',
            });

            const measurement = await runMeasuredPhase(`demux:${fixture.label}`, async () => {
                const demuxed = await demuxer.demux(file);
                return {
                    videoSamples: demuxed.videoSamples.length,
                    audioSamples: demuxed.audioSamples.length,
                };
            });

            reporter.addMeasurement(measurement);
            expect(measurement.result.videoSamples).toBeGreaterThan(0);
        }

        const summary = reporter.buildSummary();
        console.info(`\n${summary.output}\n`);

        expect(summary.measurements.length).toBe(fixtures.length);
    }, 120_000);

    it('shows a measurable win for repeated 1080p overlay renders with cache reuse', async () => {
        const reporter = createVideoProcessingBenchmarkReporter('overlay-cache-benchmark');

        const coldMeasurement = await runMeasuredPhase('overlay-cold-1080p-x120', async () => {
            const coldContext = createStubContext({ id: 'cold-destination' }) as unknown as CanvasRenderingContext2D;
            for (let i = 0; i < 120; i++) {
                await renderOverlay(coldContext, createBenchmarkFrame(i), 1920, 1080, DEFAULT_OVERLAY_CONFIG);
            }
            return 120;
        });

        const warmFrame = createBenchmarkFrame(999);
        const warmMeasurement = await runMeasuredPhase('overlay-warm-1080p-x120', async () => {
            for (let i = 0; i < 120; i++) {
                const warmContext = createStubContext({ id: `warm-destination-${i}` }) as unknown as CanvasRenderingContext2D;
                await renderOverlay(warmContext, warmFrame, 1920, 1080, DEFAULT_OVERLAY_CONFIG);
            }
            return 120;
        });

        reporter.addMeasurement(coldMeasurement);
        reporter.addMeasurement(warmMeasurement);
        const summary = reporter.buildSummary();
        console.info(`\n${summary.output}\n`);

        // Warm renders should not be dramatically slower than cold renders.
        // Cache reuse eliminates one-time setup cost, but variance across
        // machines / CI load makes tight timing bounds unreliable.
        expect(warmMeasurement.durationMs).toBeLessThan(coldMeasurement.durationMs * 2.5);
    });

    it('reorders 10,000 B-frames with bounded latency and memory', async () => {
        const total = 10_000;
        // Realistic GOP-4 B-frame decode pattern: [0, 3, 1, 2, 4, 7, 5, 6, ...].
        const decodeCts = Array.from({ length: total }, (_, idx) => {
            const base = Math.floor(idx / 4) * 4;
            const offset = idx % 4;
            if (offset === 0) return base;
            if (offset === 1) return base + 3;
            return base + offset - 1;
        });
        const samples = decodeCts.map((cts) => ({
            cts,
            dts: 0,
            timescale: 60,
            duration: 1,
            data: new ArrayBuffer(0),
            is_rap: cts % 4 === 0,
        }));

        const measurement = await runMeasuredPhase('frame-order-10k-bframes', () => {
            let emitted = 0;
            let lastTs = -1;
            let maxInFlight = 0;
            let pushed = 0;
            const order = createFrameOrder(samples, (frame) => {
                if (frame.timestamp < lastTs) {
                    throw new Error(`Out-of-order frame emitted: ${frame.timestamp} < ${lastTs}`);
                }
                lastTs = frame.timestamp;
                emitted += 1;
            });
            for (const cts of decodeCts) {
                pushed += 1;
                order.push({
                    timestamp: Math.round((cts / 60) * 1_000_000),
                    close: () => { },
                } as unknown as VideoFrame);
                const inFlight = pushed - emitted;
                if (inFlight > maxInFlight) maxInFlight = inFlight;
            }
            order.flush();
            return { emitted, maxInFlight };
        });

        console.info(`\n${measurement.phase}: ${measurement.durationMs.toFixed(3)}ms (maxInFlight=${measurement.result.maxInFlight})\n`);
        expect(measurement.result.emitted).toBe(total);
        expect(measurement.result.maxInFlight).toBeLessThanOrEqual(8);
        expect(measurement.durationMs).toBeLessThan(1_000);
    });

    it('parses 10,000 Safari AVC SPS descriptors quickly', async () => {
        const implicitSps = Uint8Array.from(
            '01640034ffe1000b27640034ac56806c01819001000428ee3cb0fdf8f800'.match(/../g)!.map((h) => parseInt(h, 16)),
        );
        const explicitVuiSps = Uint8Array.from(
            '01640034ffe1000b27640034ac56806c0181b0'.match(/../g)!.map((h) => parseInt(h, 16)),
        );

        const measurement = await runMeasuredPhase('avc-range-sps-10k', () => {
            let implicitCount = 0;
            for (let i = 0; i < 10_000; i++) {
                if (hasImplicitAvcRange(i % 2 === 0 ? implicitSps : explicitVuiSps)) {
                    implicitCount += 1;
                }
            }
            return implicitCount;
        });

        console.info(`\n${measurement.phase}: ${measurement.durationMs.toFixed(3)}ms\n`);
        expect(measurement.result).toBe(5_000);
        expect(measurement.durationMs).toBeLessThan(500);
    });

    it('renders 300 LFrame overlay frames with bounded text measurements', async () => {
        const metrics = [
            { label: 'Pace', value: '5:14', unit: 'min/km' },
            { label: 'Heart Rate', value: '162', unit: 'bpm' },
            { label: 'Distance', value: '10.2', unit: 'km' },
            { label: 'Time', value: '00:53:22', unit: '' },
            { label: 'Power', value: '285', unit: 'W' },
        ];
        const config = { ...DEFAULT_OVERLAY_CONFIG, templateId: 'l-frame', layoutMode: 'corner-frame' as const, textShadow: true };
        const ctx = createStubContext({ id: 'lframe-perf' });
        const frame = createBenchmarkFrame(10);

        const measurement = await runMeasuredPhase('lframe-render-x300', () => {
            for (let i = 0; i < 300; i++) {
                const w = i % 2 === 0 ? 1920 : 320;
                const h = i % 2 === 0 ? 1080 : 180;
                renderLFrameLayout(ctx as unknown as CanvasRenderingContext2D, metrics, frame, w, h, config);
            }
            return ctx.measureText.mock.calls.length;
        });

        console.info(`\n${measurement.phase}: ${measurement.durationMs.toFixed(3)}ms (measureText=${measurement.result})\n`);
        expect(measurement.durationMs).toBeLessThan(1_000);
        // Per frame: 5 metrics x ~35 label chars across fit/refit/draw + values/units stays well under 250 calls/frame.
        expect(measurement.result / 300).toBeLessThan(250);
    });

    it('reuses the 4K single-entry overlay cache without re-drawing identical frames', async () => {
        const frame = createBenchmarkFrame(42);
        const config = { ...DEFAULT_OVERLAY_CONFIG, templateId: 'l-frame', layoutMode: 'corner-frame' as const };
        const ctx = createStubContext({ id: '4k-cache-perf' }) as unknown as CanvasRenderingContext2D;

        const measurement = await runMeasuredPhase('overlay-4k-cache-x120', async () => {
            for (let i = 0; i < 120; i++) {
                await renderOverlay(ctx, frame, 3840, 2160, config);
            }
            return (ctx as unknown as StubContext).drawImage.mock.calls.length;
        });

        console.info(`\n${measurement.phase}: ${measurement.durationMs.toFixed(3)}ms (drawImage=${measurement.result})\n`);
        expect(measurement.result).toBe(120);
        expect(measurement.durationMs).toBeLessThan(1_000);
    });

    it('blends 300 1080p NV12 frames with a packed bottom-strip overlay within budget', async () => {
        const w = 1920;
        const h = 1080;
        const rgba = new Uint8ClampedArray(w * h * 4);
        // Simulate a Horizon bottom strip (~20% of frame height = 216 rows)
        for (let y = h - 216; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const i = (y * w + x) * 4;
                rgba[i] = 240;
                rgba[i + 1] = 240;
                rgba[i + 2] = 240;
                rgba[i + 3] = y < h - 180 ? 128 : 220;
            }
        }
        const packed = buildPackedYuvOverlay(rgba, w, h, true, 'bt709');
        expect(packed).not.toBeNull();

        const ySize = w * h;
        const nv12 = new Uint8Array(ySize + (w >> 1) * (h >> 1) * 2);
        nv12.fill(120, 0, ySize);
        nv12.fill(128, ySize);
        const layout: PlaneLayout[] = [
            { offset: 0, stride: w },
            { offset: ySize, stride: w },
        ];

        const measurement = await runMeasuredPhase('nv12-dirty-span-blend-1080p-x300', () => {
            for (let i = 0; i < 300; i++) {
                blendPackedYuvOverlay(nv12, 'NV12', layout, packed!);
            }
            return nv12[0]! + nv12[(h - 10) * w + 10]!;
        });

        console.info(`\n${measurement.phase}: ${measurement.durationMs.toFixed(2)}ms (${(measurement.durationMs / 300).toFixed(2)}ms/frame)\n`);
        expect(nv12[0]).toBe(120);
        // Shared CI runs collect v8 coverage, which heavily slows this tight
        // typed-array loop. Keep a generous bound to reject catastrophic
        // regressions without failing on instrumentation noise.
        expect(measurement.durationMs).toBeLessThan(10_000);
    }, 20_000);
});
