import { ensureTrailRunFonts } from './trailRunFonts';
import type { TelemetryFrame, ExtendedOverlayConfig, MetricItem } from '../core/types';
import { formatPace } from './telemetryCore';
import { getTemplateConfig } from './templates';
import type { OverlayContext2D } from './overlayUtils';
import { isValidElapsedText } from './overlayUtils';
import { renderHorizonLayout } from './layouts/horizonLayout';
import { renderMarginLayout } from './layouts/marginLayout';
import { renderLFrameLayout } from './layouts/lframeLayout';
import { renderClassicLayout } from './layouts/classicLayout';
import { renderTrailRunLayout } from './layouts/trailRunLayout';
import { renderCyclingProLayout } from './layouts/cyclingProLayout';
import { renderGhostRunLayout } from './layouts/ghostRunLayout';
import type { GhostRunRoute } from './ghostRunRoute';
import { renderExtendedLayout } from './layouts/extendedLayouts';
import { WebGPUAdapter } from './webgpu/webgpuAdapter';

type CachedOverlay = {
    canvas: OffscreenCanvas | HTMLCanvasElement;
};

type ScratchOverlay = {
    canvas: OffscreenCanvas | HTMLCanvasElement;
    ctx: OverlayContext2D;
    width: number;
    height: number;
};

const overlayCache = new Map<string, CachedOverlay>();
const scratchOverlays = new WeakMap<object, ScratchOverlay>();
const MAX_CACHE_ENTRIES = 200;
const MAX_CACHE_PIXELS = 1280 * 720;
const HIGH_RES_SINGLE_CACHE_MAX_PIXELS = 3840 * 2160;

let highResolutionOverlayCache: { key: string; overlay: CachedOverlay } | null = null;

/** Metric data prepared for rendering */
export type { MetricItem } from '../core/types';

export interface OverlayRenderContext {
    ghostRoute?: GhostRunRoute;
    hrHistory?: number[];
    elevationHistory?: number[];
    destinationHasBaseFrame?: boolean;
}

/** Default overlay configuration */
export const DEFAULT_OVERLAY_CONFIG: ExtendedOverlayConfig = {
    templateId: 'horizon',
    layoutMode: 'bottom-bar',
    position: 'bottom-left',
    backgroundOpacity: 0.85,
    fontSizePercent: 2.4,
    showHr: true,
    showPace: true,
    showDistance: true,
    showTime: true,
    showSpeed: false,
    showGrade: false,
    showElevation: false,
    showCadence: false,
    showPower: false,
    fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    textColor: '#FFFFFF',
    backgroundColor: '#000000',
    borderWidth: 0,
    borderColor: 'transparent',
    cornerRadius: 0,
    textShadow: false,
    textShadowColor: '#000000',
    textShadowBlur: 0,
    lineSpacing: 1.2,
    layout: 'horizontal',
    iconStyle: 'none',
    gradientBackground: true,
    gradientStartColor: 'rgba(0,0,0,0)',
    gradientEndColor: 'rgba(0,0,0,0.9)',
    labelStyle: 'uppercase',
    valueFontWeight: 'bold',
    valueSizeMultiplier: 2.5,
    labelSizeMultiplier: 0.4,
    labelLetterSpacing: 0.15,
    accentColor: '#ef4444',
};

/**
 * Render the telemetry overlay onto a canvas.
 * Uses WebGPU acceleration when available, falls back to Canvas 2D.
 */
export async function renderOverlay(
    ctx: OverlayContext2D,
    frame: TelemetryFrame,
    videoWidth: number,
    videoHeight: number,
    config: ExtendedOverlayConfig = DEFAULT_OVERLAY_CONFIG,
    renderContext: OverlayRenderContext = {},
): Promise<void> {
    if (!isRenderableSize(videoWidth, videoHeight)) return;

    const effectiveConfig = getEffectiveConfig(config);
    if (effectiveConfig.templateId === 'classic' || ['ghost-run', 'trail-run', 'cycling-pro', 'arc-gauge', 'hero-number', 'cinematic-bar', 'ticker-tape', 'whisper', 'two-tone', 'condensed-strip', 'soft-rounded', 'thin-line', 'swiss-grid', 'garmin-style', 'bottom-bar', 'side-margins', 'corner-frame'].includes(effectiveConfig.layoutMode || '')) await ensureTrailRunFonts();
    const metrics = buildMetrics(frame, effectiveConfig);
    const shouldRenderFixedTemplate = shouldRenderWithoutMetrics(effectiveConfig);

    if (metrics.length === 0 && !shouldRenderFixedTemplate) {
        return;
    }

    // Check cache first using display-level values (reduces unnecessary rerenders).
    const cacheStrategy = effectiveConfig.layoutMode === 'ghost-run' ? 'none' : getCacheStrategy(videoWidth, videoHeight);
    const cacheKey = cacheStrategy !== 'none'
        ? buildCacheKey(metrics, effectiveConfig, videoWidth, videoHeight, renderContext, frame)
        : undefined;

    if (cacheKey) {
        const cached = getCachedOverlay(cacheKey, cacheStrategy);
        if (cached) {
            ctx.drawImage(cached.canvas as CanvasImageSource, 0, 0);
            return;
        }
    }

    const overlayTarget = cacheStrategy === 'high-resolution-single'
        ? getOrCreateHighResCacheTarget(videoWidth, videoHeight)
        : createOverlayTarget(ctx, videoWidth, videoHeight);
    if (!overlayTarget) return;

    const { canvas: overlayCanvas, ctx: overlayCtx } = overlayTarget;
    if (typeof overlayCtx.clearRect === 'function') {
        overlayCtx.clearRect(0, 0, videoWidth, videoHeight);
    }

    const layoutMode = effectiveConfig.layoutMode || 'box';
    renderLayout(overlayCtx, metrics, frame, videoWidth, videoHeight, effectiveConfig, layoutMode, renderContext);

    if (cacheKey) {
        if (cacheStrategy === 'high-resolution-single') {
            highResolutionOverlayCache = {
                key: cacheKey,
                overlay: { canvas: overlayCanvas },
            };
        } else {
            cacheOverlay(cacheKey, overlayCanvas, videoWidth, videoHeight, cacheStrategy);
        }
    }

    // Composite directly onto the 2D destination canvas. Calling WebGPU here
    // would force a 2D->GPU->onSubmittedWorkDone()->2D round-trip on every frame,
    // which stalls the pipeline (especially on iOS WebKit / 4K).
    ctx.drawImage(overlayCanvas as CanvasImageSource, 0, 0);
}

function getEffectiveConfig(config: ExtendedOverlayConfig): ExtendedOverlayConfig {
    if (config.templateId && config.templateId !== 'custom') {
        const templateConfig = getTemplateConfig(config.templateId);
        return { ...templateConfig, ...config };
    }
    return config;
}

const BASIC_LAYOUTS: Record<string, (ctx: OverlayContext2D, metrics: MetricItem[], w: number, h: number, config: ExtendedOverlayConfig) => void> = {
    'bottom-bar': renderHorizonLayout,
    'side-margins': renderMarginLayout,
    'box': renderClassicLayout,
};

function renderLayout(
    ctx: OverlayContext2D,
    metrics: MetricItem[],
    frame: TelemetryFrame,
    w: number,
    h: number,
    config: ExtendedOverlayConfig,
    layoutMode: string,
    renderContext: OverlayRenderContext,
): void {
    if (layoutMode === 'trail-run') {
        renderTrailRunLayout(ctx, frame, w, h, config, renderContext);
        return;
    }

    if (layoutMode === 'ghost-run') {
        renderGhostRunLayout(ctx, frame, w, h, config, renderContext);
        return;
    }

    if (layoutMode === 'cycling-pro') {
        renderCyclingProLayout(ctx, frame, w, h, config);
        return;
    }

    if (layoutMode === 'corner-frame') {
        renderLFrameLayout(ctx, metrics, frame, w, h, config);
        return;
    }

    const basicRenderer = BASIC_LAYOUTS[layoutMode];
    if (basicRenderer) {
        basicRenderer(ctx, metrics, w, h, config);
        return;
    }

    renderExtendedLayout(ctx, metrics, w, h, config, layoutMode);
}

export function buildMetrics(frame: TelemetryFrame, config: ExtendedOverlayConfig): MetricItem[] {
    const items: MetricItem[] = [];

    if (config.showPace) {
        if (frame.paceSecondsPerKm !== undefined && Number.isFinite(frame.paceSecondsPerKm)) {
            const paceStr = formatPace(frame.paceSecondsPerKm);
            if (paceStr) items.push({ label: 'Pace', value: paceStr, unit: 'min/km' });
        } else if (frame.isPaused) {
            items.push({ label: 'Pace', value: '--:--', unit: 'min/km' });
        }
    }
    if (config.showHr && frame.hr !== undefined && Number.isFinite(frame.hr)) {
        items.push({ label: 'Heart Rate', value: String(frame.hr), unit: 'bpm' });
    }
    if (config.showDistance && Number.isFinite(frame.distanceKm)) {
        items.push({ label: 'Distance', value: frame.distanceKm.toFixed(1), unit: 'km' });
    }
    if (config.showTime && isValidElapsedText(frame.elapsedTime)) {
        items.push({ label: 'Time', value: frame.elapsedTime, unit: '' });
    }
    if (config.showSpeed && frame.speedKmh !== undefined && Number.isFinite(frame.speedKmh)) {
        items.push({ label: 'Speed', value: frame.speedKmh.toFixed(frame.speedKmh >= 100 ? 0 : 1), unit: 'km/h' });
    }
    if (config.showGrade && frame.gradePercent !== undefined && Number.isFinite(frame.gradePercent)) {
        items.push({ label: 'Grade', value: frame.gradePercent.toFixed(1), unit: '%' });
    }
    if (config.showElevation && frame.elevationM !== undefined && Number.isFinite(frame.elevationM)) {
        items.push({ label: 'Elevation', value: Math.round(frame.elevationM).toString(), unit: 'm' });
    }
    if (config.showCadence && frame.cadenceRpm !== undefined && Number.isFinite(frame.cadenceRpm)) {
        items.push({ label: 'Cadence', value: Math.round(frame.cadenceRpm).toString(), unit: 'rpm' });
    }
    if (config.showPower && frame.powerWatts !== undefined && Number.isFinite(frame.powerWatts)) {
        items.push({ label: 'Power', value: Math.round(frame.powerWatts).toString(), unit: 'W' });
    }

    return items;
}

function shouldRenderWithoutMetrics(config: ExtendedOverlayConfig): boolean {
    return config.layoutMode === 'trail-run' || config.layoutMode === 'cycling-pro' || config.layoutMode === 'ghost-run';
}

function quantizeHistory(values: number[] | undefined, step: number): number[] | undefined {
    if (!values || values.length === 0) return undefined;
    return values.map((v) => (Number.isFinite(v) ? Math.round(v / step) : 0));
}

/**
 * Compute a deterministic cache key for a telemetry frame + overlay config.
 * Returns `null` for layouts whose visual state changes continuously per frame (e.g. `ghost-run`).
 */
export function buildOverlayCacheKey(
    frame: TelemetryFrame,
    width: number,
    height: number,
    config: ExtendedOverlayConfig = DEFAULT_OVERLAY_CONFIG,
    renderContext: OverlayRenderContext = {},
): string | null {
    const effectiveConfig = getEffectiveConfig(config);
    if (effectiveConfig.layoutMode === 'ghost-run') return null;

    const metrics = buildMetrics(frame, effectiveConfig);
    const isTrailRun = effectiveConfig.templateId === 'trail-run' || effectiveConfig.layoutMode === 'trail-run';
    return buildCacheKey(
        metrics,
        effectiveConfig,
        width,
        height,
        renderContext,
        isTrailRun ? frame : undefined,
    );
}

function buildCacheKey(
    metrics: MetricItem[],
    config: ExtendedOverlayConfig,
    width: number,
    height: number,
    renderContext: OverlayRenderContext,
    trailRunFrame?: TelemetryFrame,
): string {
    const isTrailRun = config.templateId === 'trail-run' || config.layoutMode === 'trail-run';
    return JSON.stringify({
        metrics,
        pos: config.position,
        opacity: config.backgroundOpacity,
        font: config.fontSizePercent,
        showHr: config.showHr,
        showPace: config.showPace,
        showDistance: config.showDistance,
        showTime: config.showTime,
        showSpeed: config.showSpeed,
        showGrade: config.showGrade,
        showElevation: config.showElevation,
        showCadence: config.showCadence,
        showPower: config.showPower,
        templateId: config.templateId,
        layoutMode: config.layoutMode,
        fontFamily: config.fontFamily,
        textColor: config.textColor,
        backgroundColor: config.backgroundColor,
        valueFontWeight: config.valueFontWeight,
        valueSizeMultiplier: config.valueSizeMultiplier,
        accentColor: config.accentColor,
        trailRunDistance: isTrailRun && trailRunFrame && Number.isFinite(trailRunFrame.distanceKm)
            ? trailRunFrame.distanceKm.toFixed(2)
            : undefined,
        trailRunHrHistory: isTrailRun
            ? quantizeHistory(renderContext.hrHistory, 1)
            : undefined,
        trailRunElevationHistory: isTrailRun
            ? quantizeHistory(renderContext.elevationHistory, 0.5)
            : undefined,
        width,
        height,
    });
}

function getCacheStrategy(
    width: number,
    height: number,
): 'standard' | 'high-resolution-single' | 'none' {
    const pixelCount = width * height;
    if (pixelCount <= MAX_CACHE_PIXELS) return 'standard';
    if (pixelCount <= HIGH_RES_SINGLE_CACHE_MAX_PIXELS) return 'high-resolution-single';
    return 'none';
}

function getCachedOverlay(
    key: string,
    strategy: 'standard' | 'high-resolution-single' | 'none',
): CachedOverlay | undefined {
    if (strategy === 'standard') {
        return overlayCache.get(key);
    }

    if (strategy === 'high-resolution-single' && highResolutionOverlayCache?.key === key) {
        return highResolutionOverlayCache.overlay;
    }

    return undefined;
}

function cacheOverlay(
    key: string,
    sourceCanvas: OffscreenCanvas | HTMLCanvasElement,
    width: number,
    height: number,
    strategy: 'standard' | 'high-resolution-single' | 'none',
): void {
    if (
        strategy === 'none' ||
        !isRenderableSize(width, height) ||
        sourceCanvas.width <= 0 ||
        sourceCanvas.height <= 0
    ) return;

    if (strategy === 'high-resolution-single') {
        const reusable = highResolutionOverlayCache?.overlay.canvas;
        const cacheCanvas = reusable && reusable.width === width && reusable.height === height
            ? reusable
            : createCanvas(width, height);
        const cacheCtx = getCanvasContext(cacheCanvas);
        if (!cacheCtx) return;

        if (typeof cacheCtx.clearRect === 'function') {
            cacheCtx.clearRect(0, 0, width, height);
        }
        cacheCtx.drawImage(sourceCanvas as CanvasImageSource, 0, 0);
        highResolutionOverlayCache = {
            key,
            overlay: { canvas: cacheCanvas },
        };
        return;
    }

    if (overlayCache.size >= MAX_CACHE_ENTRIES) {
        const firstKey = overlayCache.keys().next().value as string | undefined;
        if (firstKey) overlayCache.delete(firstKey);
    }

    const cacheCanvas = createCanvas(width, height);
    const cacheCtx = getCanvasContext(cacheCanvas);
    if (!cacheCtx) return;

    cacheCtx.drawImage(sourceCanvas as CanvasImageSource, 0, 0);
    overlayCache.set(key, { canvas: cacheCanvas });
}

function getOrCreateHighResCacheTarget(
    width: number,
    height: number,
): { canvas: OffscreenCanvas | HTMLCanvasElement; ctx: OverlayContext2D } | null {
    if (!isRenderableSize(width, height)) return null;
    const reusable = highResolutionOverlayCache?.overlay.canvas;
    const canvas = reusable && reusable.width === width && reusable.height === height
        ? reusable
        : createCanvas(width, height);
    const ctx = getCanvasContext(canvas);
    if (!ctx) return null;
    return { canvas, ctx };
}

function createOverlayTarget(
    destinationCtx: OverlayContext2D,
    width: number,
    height: number,
): { canvas: OffscreenCanvas | HTMLCanvasElement; ctx: OverlayContext2D } | null {
    if (!isRenderableSize(width, height)) return null;

    const key = destinationCtx.canvas as unknown as object;
    const cached = scratchOverlays.get(key);
    if (cached && cached.width === width && cached.height === height) {
        return { canvas: cached.canvas, ctx: cached.ctx };
    }

    const canvas = createCanvas(width, height);
    const ctx = getCanvasContext(canvas);

    if (!ctx) return null;
    scratchOverlays.set(key, { canvas, ctx, width, height });
    return { canvas, ctx };
}

function createCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
    const canvas = typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(width, height)
        : document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
}

function isRenderableSize(width: number, height: number): boolean {
    return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
}

function getCanvasContext(
    canvas: OffscreenCanvas | HTMLCanvasElement,
): OverlayContext2D | null {
    if (canvas instanceof OffscreenCanvas) {
        return canvas.getContext('2d');
    }
    return canvas.getContext('2d');
}

/**
 * Render overlay onto a VideoFrame and return a new frame with overlay.
 * Uses WebGPU acceleration when available.
 */
export async function renderOverlayOnFrame(
    videoFrame: VideoFrame,
    telemetryFrame: TelemetryFrame,
    config: ExtendedOverlayConfig = DEFAULT_OVERLAY_CONFIG,
    renderContext: OverlayRenderContext = {},
): Promise<VideoFrame> {
    const width = videoFrame.displayWidth;
    const height = videoFrame.displayHeight;
    if (!isRenderableSize(width, height)) return videoFrame;

    const effectiveConfig = getEffectiveConfig(config);
    if (effectiveConfig.templateId === 'classic' || ['ghost-run', 'trail-run', 'cycling-pro', 'arc-gauge', 'hero-number', 'cinematic-bar', 'ticker-tape', 'whisper', 'two-tone', 'condensed-strip', 'soft-rounded', 'thin-line', 'swiss-grid', 'garmin-style', 'bottom-bar', 'side-margins', 'corner-frame'].includes(effectiveConfig.layoutMode || '')) await ensureTrailRunFonts();
    const metrics = buildMetrics(telemetryFrame, effectiveConfig);
    const shouldRenderFixedTemplate = shouldRenderWithoutMetrics(effectiveConfig);

    if (metrics.length > 0 || shouldRenderFixedTemplate) {
        const cacheStrategy = effectiveConfig.layoutMode === 'ghost-run' ? 'none' : getCacheStrategy(width, height);
        const cacheKey = cacheStrategy !== 'none'
            ? buildCacheKey(metrics, effectiveConfig, width, height, renderContext)
            : undefined;

        let overlayCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;

        if (cacheKey) {
            const cached = getCachedOverlay(cacheKey, cacheStrategy);
            if (cached) {
                overlayCanvas = cached.canvas;
            }
        }

        if (!overlayCanvas) {
            const standaloneCanvas = createCanvas(width, height);
            const standaloneCtx = getCanvasContext(standaloneCanvas);
            if (standaloneCtx) {
                if (typeof standaloneCtx.clearRect === 'function') {
                    standaloneCtx.clearRect(0, 0, width, height);
                }
                const layoutMode = effectiveConfig.layoutMode || 'box';
                renderLayout(standaloneCtx, metrics, telemetryFrame, width, height, effectiveConfig, layoutMode, renderContext);
                overlayCanvas = standaloneCanvas;

                if (cacheKey) {
                    cacheOverlay(cacheKey, standaloneCanvas, width, height, cacheStrategy);
                    overlayCanvas = getCachedOverlay(cacheKey, cacheStrategy)?.canvas ?? standaloneCanvas;
                }
            }
        }

        if (overlayCanvas && WebGPUAdapter.isSupported()) {
            try {
                const adapter = WebGPUAdapter.getInstance();
                if (adapter.isEnabled()) {
                    const gpuFrame = await adapter.compositeVideoFrame(
                        videoFrame,
                        overlayCanvas as CanvasImageSource,
                        width,
                        height,
                        cacheKey,
                    );
                    if (gpuFrame) return gpuFrame;
                }
            } catch (error) {
                console.warn('WebGPU VideoFrame compositing failed, using Canvas fallback:', error);
            }
        }
    }

    // Canvas 2D fallback
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d')!;

    ctx.drawImage(videoFrame, 0, 0, width, height);
    await renderOverlay(ctx, telemetryFrame, width, height, config, {
        ...renderContext,
        destinationHasBaseFrame: true,
    });

    return new VideoFrame(canvas, {
        timestamp: videoFrame.timestamp,
        duration: videoFrame.duration ?? undefined,
    });
}
