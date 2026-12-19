/**
 * Unit tests for overlay-utils module.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
    clamp,
    getResolutionTuning,
    fontWeightValue,
    applyTextShadow,
    measureTrackedTextWidth,
    getMarginLabel,
    addSmoothGradientStops,
    OVERLAY_SCRIM_EASE_END_STOP,
} from '../modules/overlayUtils';

describe('overlay-utils', () => {
    describe('clamp', () => {
        it('should clamp value within range', () => {
            expect(clamp(5, 0, 10)).toBe(5);
            expect(clamp(-5, 0, 10)).toBe(0);
            expect(clamp(15, 0, 10)).toBe(10);
        });

        it('should handle edge cases', () => {
            expect(clamp(0, 0, 10)).toBe(0);
            expect(clamp(10, 0, 10)).toBe(10);
        });
    });

    describe('getResolutionTuning', () => {
        it('should return default scaling for 1080p', () => {
            const tuning = getResolutionTuning(1920, 1080);
            expect(tuning.textScale).toBeCloseTo(1, 1);
            expect(tuning.spacingScale).toBeCloseTo(1, 1);
            expect(tuning.labelTrackingScale).toBe(1);
        });

        it('should scale down for smaller resolutions', () => {
            const tuning = getResolutionTuning(1280, 720);
            expect(tuning.textScale).toBeLessThan(1);
            expect(tuning.spacingScale).toBeLessThan(1);
        });

        it('should scale up for larger resolutions', () => {
            const tuning = getResolutionTuning(3840, 2160);
            expect(tuning.textScale).toBeGreaterThan(1);
        });

        it('should use short side for scaling calculations', () => {
            const tuning = getResolutionTuning(1920, 1080);
            expect(tuning.textScale).toBeGreaterThan(0.86);
            expect(tuning.textScale).toBeLessThan(1.18);
        });

        it('should reduce label tracking for small screens', () => {
            const tuning = getResolutionTuning(800, 480);
            expect(tuning.labelTrackingScale).toBe(0.82);
        });
    });

    describe('fontWeightValue', () => {
        it('should return numeric weight values', () => {
            expect(fontWeightValue('light')).toBe(300);
            expect(fontWeightValue('normal')).toBe(400);
            expect(fontWeightValue('medium')).toBe(500);
            expect(fontWeightValue('semibold')).toBe(600);
            expect(fontWeightValue('bold')).toBe(700);
        });

        it('should return 400 for unknown weights', () => {
            expect(fontWeightValue('unknown')).toBe(400);
            expect(fontWeightValue('')).toBe(400);
        });
    });

    describe('getMarginLabel', () => {
        it('should return abbreviations for known labels', () => {
            expect(getMarginLabel('Heart Rate')).toBe('HR');
            expect(getMarginLabel('heart rate')).toBe('HR');
            expect(getMarginLabel('HEART RATE')).toBe('HR');
            expect(getMarginLabel('Distance')).toBe('DIST');
        });

        it('should uppercase unknown labels', () => {
            expect(getMarginLabel('Speed')).toBe('SPEED');
            expect(getMarginLabel('Cadence')).toBe('CADENCE');
        });
    });

    describe('applyTextShadow', () => {
        let mockCtx: any;

        beforeEach(() => {
            mockCtx = {
                shadowColor: '',
                shadowBlur: 0,
                shadowOffsetX: 0,
                shadowOffsetY: 0,
            };
        });

        it('should apply text shadow when enabled', () => {
            const config = {
                textShadow: true,
                textShadowColor: '#000000',
                textShadowBlur: 4,
            };
            applyTextShadow(mockCtx, config as any);
            expect(mockCtx.shadowColor).toBe('#000000');
            expect(mockCtx.shadowBlur).toBe(4);
        });

        it('should not apply shadow when disabled', () => {
            const config = { textShadow: false };
            applyTextShadow(mockCtx, config as any);
            expect(mockCtx.shadowColor).toBe('');
        });

        it('should not apply shadow when color not specified', () => {
            const config = { textShadow: true };
            applyTextShadow(mockCtx, config as any);
            expect(mockCtx.shadowColor).toBe('');
        });
    });

    describe('measureTrackedTextWidth', () => {
        let mockCtx: any;

        beforeEach(() => {
            mockCtx = {
                measureText: vi.fn((text: string) => ({ width: text.length * 10 })),
            };
        });

        it('should return 0 for empty text', () => {
            expect(measureTrackedTextWidth(mockCtx, '', 0.1, 12)).toBe(0);
        });

        it('should calculate width with letter spacing', () => {
            const width = measureTrackedTextWidth(mockCtx, 'ABC', 0.1, 12);
            expect(width).toBeGreaterThan(0);
        });
    });

    describe('addSmoothGradientStops', () => {
        const collectStops = (
            startColor: string,
            endColor: string,
            options?: Parameters<typeof addSmoothGradientStops>[3],
        ) => {
            const stops: Array<[number, string]> = [];
            const gradient = {
                addColorStop: (offset: number, color: string) => { stops.push([offset, color]); },
            } as unknown as CanvasGradient;
            addSmoothGradientStops(gradient, startColor, endColor, options);
            return stops;
        };

        it('generates a monotonic smootherstep ramp across 0 -> 1 for bounded cards', () => {
            const stops = collectStops('#000000', '#333333');
            expect(stops.length).toBeGreaterThan(3);
            expect(stops[0]).toEqual([0, '#000000']);
            expect(stops[stops.length - 1]).toEqual([1, '#333333']);
            const red = (c: string) => Number(c.match(/^rgba\((\d+),/)?.[1] ?? '0');
            for (let i = 2; i < stops.length - 1; i += 1) {
                expect(red(stops[i]![1])).toBeGreaterThanOrEqual(red(stops[i - 1]![1]));
            }
            // Gentle ease-in at the start edge.
            expect(red(stops[1]![1])).toBeLessThan(0x33 * stops[1]![0] * 0.25);
        });

        it('holds endColor after easeEndStop for edge-fading scrims', () => {
            const stops = collectStops('rgba(0,0,0,0)', 'rgba(0,0,0,0.9)', {
                easeEndStop: OVERLAY_SCRIM_EASE_END_STOP,
            });
            expect(stops[0]).toEqual([0, 'rgba(0,0,0,0)']);
            expect(stops[stops.length - 2]).toEqual([OVERLAY_SCRIM_EASE_END_STOP, 'rgba(0,0,0,0.9)']);
            expect(stops[stops.length - 1]).toEqual([1, 'rgba(0,0,0,0.9)']);
        });

        it('preserves the opaque endpoint RGB when fading from transparent', () => {
            const stops = collectStops('transparent', '#ffffff');
            expect(stops[1]![1]).toMatch(/^rgba\(255,255,255,/);
        });

        it('falls back cleanly for unparseable CSS color formats', () => {
            const stops = collectStops('var(--a)', 'oklch(0.5 0.1 200)', {
                easeEndStop: OVERLAY_SCRIM_EASE_END_STOP,
            });
            expect(stops).toEqual([
                [0, 'var(--a)'],
                [OVERLAY_SCRIM_EASE_END_STOP, 'oklch(0.5 0.1 200)'],
                [1, 'oklch(0.5 0.1 200)'],
            ]);
        });
    });
});
