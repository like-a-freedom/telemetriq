import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderOverlay, buildMetrics, DEFAULT_OVERLAY_CONFIG } from '../modules/overlayRenderer';
import type { TelemetryFrame, ExtendedOverlayConfig } from '../core/types';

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
    transform: ReturnType<typeof vi.fn>;
    quadraticCurveTo: ReturnType<typeof vi.fn>;
    strokeText: ReturnType<typeof vi.fn>;
    beginPath: ReturnType<typeof vi.fn>;
    roundRect: ReturnType<typeof vi.fn>;
    fill: ReturnType<typeof vi.fn>;
    save: ReturnType<typeof vi.fn>;
    restore: ReturnType<typeof vi.fn>;
    fillText: ReturnType<typeof vi.fn>;
    fillRect: ReturnType<typeof vi.fn>;
    drawImage: ReturnType<typeof vi.fn>;
    stroke: ReturnType<typeof vi.fn>;
    moveTo: ReturnType<typeof vi.fn>;
    lineTo: ReturnType<typeof vi.fn>;
    bezierCurveTo: ReturnType<typeof vi.fn>;
    arc: ReturnType<typeof vi.fn>;
    createLinearGradient: ReturnType<typeof vi.fn>;
    translate: ReturnType<typeof vi.fn>;
    rotate: ReturnType<typeof vi.fn>;
};

let offscreenCreateCount = 0;
const originalOffscreenCanvas = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;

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
        transform: vi.fn(),
        quadraticCurveTo: vi.fn(),
        strokeText: vi.fn(),
        beginPath: vi.fn(),
        roundRect: vi.fn(),
        fill: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        fillText: vi.fn(),
        fillRect: vi.fn(),
        drawImage: vi.fn(),
        stroke: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        bezierCurveTo: vi.fn(),
        arc: vi.fn(),
        createLinearGradient: vi.fn(() => fakeGradient),
        translate: vi.fn(),
        rotate: vi.fn(),
    };
}

class FakeOffscreenCanvas {
    width = 0;
    height = 0;
    private readonly ctx: StubContext;

    constructor(width: number, height: number) {
        offscreenCreateCount += 1;
        this.width = width;
        this.height = height;
        this.ctx = createStubContext(this);
    }

    getContext(type: '2d'): StubContext | null {
        if (type !== '2d') return null;
        return this.ctx;
    }
}

describe('Overlay Renderer', () => {
    beforeEach(() => {
        offscreenCreateCount = 0;
        (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = FakeOffscreenCanvas;
    });

    afterEach(() => {
        (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = originalOffscreenCanvas;
    });

    it('should skip drawing when all overlay fields are disabled', () => {
        const destinationCtx = createStubContext({ id: 'dest-empty' }) as unknown as CanvasRenderingContext2D;
        const frame: TelemetryFrame = {
            timeOffset: 10,
            distanceKm: 1.2,
            elapsedTime: '00:00:10',
            movingTimeSeconds: 10,
        };

        renderOverlay(destinationCtx, frame, 640, 360, {
            ...DEFAULT_OVERLAY_CONFIG,
            showHr: false,
            showPace: false,
            showDistance: false,
            showTime: false,
        });

        const drawCalls = (destinationCtx as unknown as StubContext).drawImage;
        expect(drawCalls).not.toHaveBeenCalled();
    });

    it('should render overlay without throwing', async () => {
        const ctx = createStubContext({ id: 'dest-basic' }) as unknown as CanvasRenderingContext2D;

        const frame: TelemetryFrame = {
            timeOffset: 60,
            hr: 150,
            paceSecondsPerKm: 300,
            distanceKm: 2.5,
            elapsedTime: '00:01:00',
            movingTimeSeconds: 60,
        };

        await expect(renderOverlay(ctx, frame, 640, 360, DEFAULT_OVERLAY_CONFIG)).resolves.toBeUndefined();
        expect((ctx as unknown as StubContext).drawImage).toHaveBeenCalledTimes(1);
    });

    it('should skip overlay rendering while the video frame has no drawable dimensions', async () => {
        const frame: TelemetryFrame = {
            timeOffset: 0,
            hr: 145,
            paceSecondsPerKm: 300,
            distanceKm: 1,
            elapsedTime: '00:00:10',
            movingTimeSeconds: 10,
        };
        const destinations = [
            { width: 0, height: 720 },
            { width: 1280, height: 0 },
            { width: Number.NaN, height: 720 },
        ];

        for (const { width, height } of destinations) {
            const ctx = createStubContext({ id: `dest-${width}x${height}` }) as unknown as CanvasRenderingContext2D;
            await expect(renderOverlay(ctx, frame, width, height, DEFAULT_OVERLAY_CONFIG)).resolves.toBeUndefined();
            expect((ctx as unknown as StubContext).drawImage).not.toHaveBeenCalled();
        }

        expect(offscreenCreateCount).toBe(0);
    });

    it('should use cache for repeated render with identical frame/config', async () => {
        const frame: TelemetryFrame = {
            timeOffset: 120,
            hr: 147,
            paceSecondsPerKm: 320,
            distanceKm: 3.42,
            elapsedTime: '00:02:00',
            movingTimeSeconds: 120,
        };

        const ctx1 = createStubContext({ id: 'dest-first' }) as unknown as CanvasRenderingContext2D;
        const ctx2 = createStubContext({ id: 'dest-second' }) as unknown as CanvasRenderingContext2D;

        await renderOverlay(ctx1, frame, 1280, 720, DEFAULT_OVERLAY_CONFIG);
        const createdAfterFirstRender = offscreenCreateCount;

        await renderOverlay(ctx2, frame, 1280, 720, DEFAULT_OVERLAY_CONFIG);

        expect((ctx2 as unknown as StubContext).drawImage).toHaveBeenCalledTimes(1);
        expect(offscreenCreateCount).toBe(createdAfterFirstRender);
    });

    it('should bypass cache for ultra-high-resolution renders above 4K', async () => {
        const frame: TelemetryFrame = {
            timeOffset: 120,
            hr: 147,
            paceSecondsPerKm: 320,
            distanceKm: 3.42,
            elapsedTime: '00:02:00',
            movingTimeSeconds: 120,
        };

        const ctx1 = createStubContext({ id: 'dest-8k-first' }) as unknown as CanvasRenderingContext2D;
        const ctx2 = createStubContext({ id: 'dest-8k-second' }) as unknown as CanvasRenderingContext2D;

        await renderOverlay(ctx1, frame, 7680, 4320, DEFAULT_OVERLAY_CONFIG);
        const createdAfterFirstRender = offscreenCreateCount;

        await renderOverlay(ctx2, frame, 7680, 4320, DEFAULT_OVERLAY_CONFIG);

        expect((ctx2 as unknown as StubContext).drawImage).toHaveBeenCalledTimes(1);
        expect(offscreenCreateCount).toBeGreaterThan(createdAfterFirstRender);
    });

    it('should reuse a bounded single-entry cache for repeated 4K renders without redrawing or reallocating', async () => {
        const frameA: TelemetryFrame = {
            timeOffset: 120,
            hr: 147,
            paceSecondsPerKm: 320,
            distanceKm: 3.42,
            elapsedTime: '00:02:00',
            movingTimeSeconds: 120,
        };
        const frameB: TelemetryFrame = {
            ...frameA,
            timeOffset: 121,
            hr: 148,
            elapsedTime: '00:02:01',
            movingTimeSeconds: 121,
        };

        const ctx1 = createStubContext({ id: 'dest-4k-first' }) as unknown as CanvasRenderingContext2D;
        const ctx2 = createStubContext({ id: 'dest-4k-second' }) as unknown as CanvasRenderingContext2D;

        await renderOverlay(ctx1, frameA, 3840, 2160, DEFAULT_OVERLAY_CONFIG);
        const createdAfterFirstRender = offscreenCreateCount;

        // Identical second frame on a different destination must hit the 4K single-entry cache (no new scratch canvas)
        await renderOverlay(ctx2, frameA, 3840, 2160, DEFAULT_OVERLAY_CONFIG);
        expect(offscreenCreateCount).toBe(createdAfterFirstRender);

        // Changed frame on ctx1 misses cache, but reuses both scratch and cached 4K canvas without allocating
        await renderOverlay(ctx1, frameB, 3840, 2160, DEFAULT_OVERLAY_CONFIG);
        expect(offscreenCreateCount).toBe(createdAfterFirstRender);
        expect((ctx1 as unknown as StubContext).drawImage).toHaveBeenCalledTimes(2);
        expect((ctx2 as unknown as StubContext).drawImage).toHaveBeenCalledTimes(1);
    });

    it('should reuse a bounded single-entry cache for repeated 1080p renders', async () => {
        const frame: TelemetryFrame = {
            timeOffset: 120,
            hr: 147,
            paceSecondsPerKm: 320,
            distanceKm: 3.42,
            elapsedTime: '00:02:00',
            movingTimeSeconds: 120,
        };

        const ctx1 = createStubContext({ id: 'dest-1080-first' }) as unknown as CanvasRenderingContext2D;
        const ctx2 = createStubContext({ id: 'dest-1080-second' }) as unknown as CanvasRenderingContext2D;

        await renderOverlay(ctx1, frame, 1920, 1080, DEFAULT_OVERLAY_CONFIG);
        const createdAfterFirstRender = offscreenCreateCount;

        await renderOverlay(ctx2, frame, 1920, 1080, DEFAULT_OVERLAY_CONFIG);

        expect((ctx2 as unknown as StubContext).drawImage).toHaveBeenCalledTimes(1);
        expect(offscreenCreateCount).toBe(createdAfterFirstRender);
    });

    it('should invalidate cache when trail-run hr history changes', async () => {
        const frame: TelemetryFrame = {
            timeOffset: 60,
            hr: 159,
            gradePercent: 27,
            elevationM: 2921,
            distanceKm: 10,
            elapsedTime: '00:01:00',
            movingTimeSeconds: 60,
        };

        const config: ExtendedOverlayConfig = {
            ...DEFAULT_OVERLAY_CONFIG,
            templateId: 'trail-run',
            layoutMode: 'trail-run',
            showPace: false,
            showDistance: false,
            showTime: false,
            showGrade: true,
            showElevation: true,
        };

        const ctx1 = createStubContext({ id: 'trail-a' }) as unknown as CanvasRenderingContext2D;
        const ctx2 = createStubContext({ id: 'trail-b' }) as unknown as CanvasRenderingContext2D;

        await renderOverlay(ctx1, frame, 1280, 720, config, { hrHistory: [148, 150, 152, 155, 159] });
        const createdAfterFirstRender = offscreenCreateCount;

        await renderOverlay(ctx2, frame, 1280, 720, config, { hrHistory: [120, 123, 126, 129, 159] });

        expect(offscreenCreateCount).toBeGreaterThan(createdAfterFirstRender);
    });

    it('should still render fixed trail-run layout placeholders when metrics are unavailable', async () => {
        const ctx = createStubContext({ id: 'trail-placeholder' }) as unknown as CanvasRenderingContext2D;
        const frame: TelemetryFrame = {
            timeOffset: 5,
            distanceKm: 0,
            elapsedTime: '00:00:05',
            movingTimeSeconds: 5,
        };

        await renderOverlay(ctx, frame, 1280, 720, {
            ...DEFAULT_OVERLAY_CONFIG,
            templateId: 'trail-run',
            layoutMode: 'trail-run',
            showPace: false,
            showDistance: false,
            showTime: false,
            showGrade: true,
            showElevation: true,
        });

        expect((ctx as unknown as StubContext).drawImage).toHaveBeenCalledTimes(1);
    });

    it('should still render the ghost-run HUD when every metric toggle is off', async () => {
        const ctx = createStubContext({ id: 'ghost-placeholder' }) as unknown as CanvasRenderingContext2D;
        const frame: TelemetryFrame = {
            timeOffset: 5,
            distanceKm: 0,
            elapsedTime: '00:00:05',
            movingTimeSeconds: 5,
        };

        await renderOverlay(ctx, frame, 1280, 720, {
            ...DEFAULT_OVERLAY_CONFIG,
            templateId: 'ghost-run',
            layoutMode: 'ghost-run',
            showHr: false,
            showPace: false,
            showDistance: false,
            showTime: false,
        });

        expect((ctx as unknown as StubContext).drawImage).toHaveBeenCalledTimes(1);
    });

    it('should bypass the cache for ghost-run so the live route redraws each frame', async () => {
        const frame: TelemetryFrame = {
            timeOffset: 120,
            hr: 147,
            paceSecondsPerKm: 320,
            distanceKm: 3.42,
            elapsedTime: '00:02:00',
            movingTimeSeconds: 120,
        };
        const config: ExtendedOverlayConfig = {
            ...DEFAULT_OVERLAY_CONFIG,
            templateId: 'ghost-run',
            layoutMode: 'ghost-run',
        };

        const ctx1 = createStubContext({ id: 'ghost-first' }) as unknown as CanvasRenderingContext2D;
        const ctx2 = createStubContext({ id: 'ghost-second' }) as unknown as CanvasRenderingContext2D;

        await renderOverlay(ctx1, frame, 1280, 720, config);
        const createdAfterFirstRender = offscreenCreateCount;

        await renderOverlay(ctx2, frame, 1280, 720, config);

        expect((ctx2 as unknown as StubContext).drawImage).toHaveBeenCalledTimes(1);
        expect(offscreenCreateCount).toBeGreaterThan(createdAfterFirstRender);
    });
});

describe('buildMetrics', () => {
    it('should build all metrics when all options enabled', () => {
        const frame: TelemetryFrame = {
            timeOffset: 0,
            distanceKm: 5.5,
            elapsedTime: '30:00',
            paceSecondsPerKm: 300,
            hr: 145,
            speedKmh: 12.4,
            gradePercent: 4.2,
            elevationM: 312,
            cadenceRpm: 88,
            powerWatts: 265,
            movingTimeSeconds: 1800,
        };

        const config = {
            ...DEFAULT_OVERLAY_CONFIG,
            showPace: true,
            showHr: true,
            showDistance: true,
            showTime: true,
            showSpeed: true,
            showGrade: true,
            showElevation: true,
            showCadence: true,
            showPower: true,
        };

        const metrics = buildMetrics(frame, config);

        expect(metrics.length).toBeGreaterThan(0);
        expect(metrics.some(m => m.label === 'Heart Rate')).toBe(true);
        expect(metrics.some(m => m.label === 'Distance')).toBe(true);
        expect(metrics.some(m => m.label === 'Time')).toBe(true);
        expect(metrics.some(m => m.label === 'Speed')).toBe(true);
        expect(metrics.some(m => m.label === 'Grade')).toBe(true);
        expect(metrics.some(m => m.label === 'Elevation')).toBe(true);
        expect(metrics.some(m => m.label === 'Cadence')).toBe(true);
        expect(metrics.some(m => m.label === 'Power')).toBe(true);
    });

    it('should exclude pace when disabled', () => {
        const frame: TelemetryFrame = {
            timeOffset: 0,
            distanceKm: 5.5,
            elapsedTime: '30:00',
            paceSecondsPerKm: 300,
            hr: 145,
            movingTimeSeconds: 1800,
        };

        const config = {
            ...DEFAULT_OVERLAY_CONFIG,
            showPace: false,
            showHr: true,
            showDistance: true,
            showTime: true,
        };

        const metrics = buildMetrics(frame, config);

        expect(metrics.some(m => m.label === 'Pace')).toBe(false);
    });

    it('should exclude heart rate when disabled', () => {
        const frame: TelemetryFrame = {
            timeOffset: 0,
            distanceKm: 5.5,
            elapsedTime: '30:00',
            paceSecondsPerKm: 300,
            hr: 145,
            movingTimeSeconds: 1800,
        };

        const config = {
            ...DEFAULT_OVERLAY_CONFIG,
            showPace: true,
            showHr: false,
            showDistance: true,
            showTime: true,
        };

        const metrics = buildMetrics(frame, config);

        expect(metrics.some(m => m.label === 'Heart Rate')).toBe(false);
    });

    it('should handle undefined pace', () => {
        const frame: TelemetryFrame = {
            timeOffset: 0,
            distanceKm: 5.5,
            elapsedTime: '30:00',
            paceSecondsPerKm: undefined,
            hr: 145,
            movingTimeSeconds: 1800,
        };

        const config = {
            ...DEFAULT_OVERLAY_CONFIG,
            showPace: true,
            showHr: true,
            showDistance: true,
            showTime: true,
        };

        const metrics = buildMetrics(frame, config);

        expect(metrics.some(m => m.label === 'Pace')).toBe(false);
    });

    it('should handle undefined heart rate', () => {
        const frame: TelemetryFrame = {
            timeOffset: 0,
            distanceKm: 5.5,
            elapsedTime: '30:00',
            paceSecondsPerKm: 300,
            hr: undefined,
            movingTimeSeconds: 1800,
        };

        const config = {
            ...DEFAULT_OVERLAY_CONFIG,
            showPace: true,
            showHr: true,
            showDistance: true,
            showTime: true,
        };

        const metrics = buildMetrics(frame, config);

        expect(metrics.some(m => m.label === 'Heart Rate')).toBe(false);
    });

    it('should return empty array when all metrics disabled', () => {
        const frame: TelemetryFrame = {
            timeOffset: 0,
            distanceKm: 5.5,
            elapsedTime: '30:00',
            paceSecondsPerKm: 300,
            hr: 145,
            movingTimeSeconds: 1800,
        };

        const config = {
            ...DEFAULT_OVERLAY_CONFIG,
            showPace: false,
            showHr: false,
            showDistance: false,
            showTime: false,
        };

        const metrics = buildMetrics(frame, config);

        expect(metrics).toHaveLength(0);
    });

    it('should skip extended metrics when the underlying telemetry values are unavailable', () => {
        const frame: TelemetryFrame = {
            timeOffset: 0,
            distanceKm: 5.5,
            elapsedTime: '30:00',
            speedKmh: undefined,
            gradePercent: undefined,
            elevationM: undefined,
            cadenceRpm: undefined,
            powerWatts: undefined,
            movingTimeSeconds: 1800,
        };

        const metrics = buildMetrics(frame, {
            ...DEFAULT_OVERLAY_CONFIG,
            showSpeed: true,
            showGrade: true,
            showElevation: true,
            showCadence: true,
            showPower: true,
        });

        expect(metrics.some(m => m.label === 'Speed')).toBe(false);
        expect(metrics.some(m => m.label === 'Grade')).toBe(false);
        expect(metrics.some(m => m.label === 'Elevation')).toBe(false);
        expect(metrics.some(m => m.label === 'Cadence')).toBe(false);
        expect(metrics.some(m => m.label === 'Power')).toBe(false);
    });

    it('should drop every metric whose underlying value is not finite', () => {
        const frame: TelemetryFrame = {
            timeOffset: 0,
            distanceKm: Number.NaN,
            elapsedTime: 'NaN:NaN',
            movingTimeSeconds: Number.NaN,
            hr: Number.NaN,
            paceSecondsPerKm: Number.NaN,
            speedKmh: Number.NaN,
            gradePercent: Number.NaN,
            elevationM: Number.NaN,
            cadenceRpm: Number.NaN,
            powerWatts: Number.POSITIVE_INFINITY,
        };
        const config: ExtendedOverlayConfig = {
            ...DEFAULT_OVERLAY_CONFIG,
            showPace: true,
            showHr: true,
            showDistance: true,
            showTime: true,
            showSpeed: true,
            showGrade: true,
            showElevation: true,
            showCadence: true,
            showPower: true,
        };

        expect(buildMetrics(frame, config)).toEqual([]);
    });

    it('should keep finite metrics while dropping their broken neighbours', () => {
        const frame: TelemetryFrame = {
            timeOffset: 60,
            distanceKm: 2.5,
            elapsedTime: '00:01:00',
            movingTimeSeconds: 60,
            hr: 148,
            paceSecondsPerKm: Number.NaN,
            speedKmh: Number.NaN,
            gradePercent: Number.NaN,
            elevationM: 123,
            cadenceRpm: Number.NaN,
            powerWatts: Number.NaN,
        };
        const config: ExtendedOverlayConfig = {
            ...DEFAULT_OVERLAY_CONFIG,
            showPace: true,
            showHr: true,
            showDistance: true,
            showTime: true,
            showSpeed: true,
            showGrade: true,
            showElevation: true,
            showCadence: true,
            showPower: true,
        };

        const labels = buildMetrics(frame, config).map(item => item.label);

        expect(labels).toContain('Heart Rate');
        expect(labels).toContain('Distance');
        expect(labels).toContain('Time');
        expect(labels).toContain('Elevation');
        for (const broken of ['Pace', 'Speed', 'Grade', 'Cadence', 'Power']) {
            expect(labels, broken).not.toContain(broken);
        }
    });

    it('should only paint the time metric when the elapsed label is a plain clock', () => {
        const config: ExtendedOverlayConfig = {
            ...DEFAULT_OVERLAY_CONFIG,
            showPace: false,
            showHr: false,
            showDistance: false,
            showTime: true,
        };
        const base = { timeOffset: 0, distanceKm: 0, movingTimeSeconds: 0 };
        const valuesFor = (elapsedTime: string) =>
            buildMetrics({ ...base, elapsedTime } as TelemetryFrame, config).map(item => item.value);

        expect(valuesFor('12:05')).toEqual(['12:05']);
        expect(valuesFor('123:59:59')).toEqual(['123:59:59']);
        expect(valuesFor('NaN:NaN')).toEqual([]);
        expect(valuesFor('Infinity:NaN')).toEqual([]);
        expect(valuesFor('')).toEqual([]);
        expect(valuesFor(undefined as unknown as string)).toEqual([]);
    });

    it('should display --:-- for Pace and 0.0 km/h for Speed when paused instead of dropping the Pace column', () => {
        const frame: TelemetryFrame = {
            timeOffset: 42,
            paceSecondsPerKm: undefined,
            speedKmh: 0,
            distanceKm: 2.5,
            elapsedTime: '12:34',
            movingTimeSeconds: 754,
            isPaused: true,
        };
        const config: ExtendedOverlayConfig = {
            ...DEFAULT_OVERLAY_CONFIG,
            showPace: true,
            showSpeed: true,
            showDistance: true,
            showTime: true,
            showHr: false,
        };

        const items = buildMetrics(frame, config);
        const paceItem = items.find(item => item.label === 'Pace');
        const speedItem = items.find(item => item.label === 'Speed');

        expect(paceItem).toEqual({ label: 'Pace', value: '--:--', unit: 'min/km' });
        expect(speedItem).toEqual({ label: 'Speed', value: '0.0', unit: 'km/h' });
    });
});
