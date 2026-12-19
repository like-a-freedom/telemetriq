import { describe, it, expect, vi } from 'vitest';
import {
    blendPackedYuvOverlay,
    buildPackedYuvOverlay,
    createYuvOverlayCompositor,
    getCodedDimensions,
    supportsDirectYuvFrame,
} from '../modules/videoProcessing/yuvOverlayCompositor';

describe('yuvOverlayCompositor', () => {
    it('swaps coded dimensions for 90 and 270 degree rotations', () => {
        expect(getCodedDimensions(1080, 1920, 0)).toEqual({ codedWidth: 1080, codedHeight: 1920 });
        expect(getCodedDimensions(1080, 1920, 90)).toEqual({ codedWidth: 1920, codedHeight: 1080 });
        expect(getCodedDimensions(1080, 1920, 180)).toEqual({ codedWidth: 1080, codedHeight: 1920 });
        expect(getCodedDimensions(1080, 1920, 270)).toEqual({ codedWidth: 1920, codedHeight: 1080 });
    });

    it('accepts aligned NV12/I420 frames and rejects cropped or unsupported formats', () => {
        const makeFrame = (overrides: Record<string, unknown> = {}) => ({
            format: 'NV12',
            codedWidth: 1920,
            codedHeight: 1080,
            visibleRect: { x: 0, y: 0, width: 1920, height: 1080 },
            copyTo: vi.fn(),
            allocationSize: vi.fn(),
            ...overrides,
        }) as unknown as VideoFrame;

        expect(supportsDirectYuvFrame(makeFrame(), 1920, 1080)).toBe(true);
        expect(supportsDirectYuvFrame(makeFrame({ format: 'I420' }), 1920, 1080)).toBe(true);
        expect(supportsDirectYuvFrame(makeFrame({ format: 'RGBA' }), 1920, 1080)).toBe(false);
        expect(supportsDirectYuvFrame(makeFrame({ codedHeight: 1088 }), 1920, 1080)).toBe(false);
        expect(
            supportsDirectYuvFrame(makeFrame({ visibleRect: { x: 2, y: 0, width: 1918, height: 1080 } }), 1920, 1080),
        ).toBe(false);
    });

    it('packs only non-transparent spans and leaves untouched NV12 pixels bit-exact', () => {
        const w = 128;
        const h = 16;
        const rgba = new Uint8ClampedArray(w * h * 4);
        // Paint two separated opaque strips in rows 12..15 (leaving rows 0..11 and middle gap untouched)
        for (let y = 12; y < 16; y++) {
            // Left white block x=0..15
            for (let x = 0; x < 16; x++) {
                const i = (y * w + x) * 4;
                rgba[i] = 255;
                rgba[i + 1] = 255;
                rgba[i + 2] = 255;
                rgba[i + 3] = 255;
            }
            // Right semi-transparent black block x=96..111 (gap of 80px > SPAN_MERGE_GAP_PX)
            for (let x = 96; x < 112; x++) {
                const i = (y * w + x) * 4;
                rgba[i] = 0;
                rgba[i + 1] = 0;
                rgba[i + 2] = 0;
                rgba[i + 3] = 128;
            }
        }

        const packed = buildPackedYuvOverlay(rgba, w, h, true, 'bt709');
        expect(packed).not.toBeNull();
        // 2 row-pairs (12..13 and 14..15) * 2 split spans per row-pair = 4 spans
        expect(packed!.spans).toHaveLength(4);
        expect(packed!.spans[0]).toMatchObject({ y: 12, x0: 0, x1: 16 });
        expect(packed!.spans[1]).toMatchObject({ y: 12, x0: 96, x1: 112 });

        // Create NV12 buffer filled with Y=200, U=90, V=170
        const ySize = w * h;
        const uvSize = (w >> 1) * (h >> 1) * 2;
        const nv12 = new Uint8Array(ySize + uvSize);
        nv12.fill(200, 0, ySize);
        for (let i = ySize; i < nv12.length; i += 2) {
            nv12[i] = 90;
            nv12[i + 1] = 170;
        }
        const layout: PlaneLayout[] = [
            { offset: 0, stride: w },
            { offset: ySize, stride: w },
        ];

        blendPackedYuvOverlay(nv12, 'NV12', layout, packed!);

        // Untouched top row stays bit-exact 200 / (90, 170)
        expect(nv12[0]).toBe(200);
        expect(nv12[ySize]).toBe(90);
        expect(nv12[ySize + 1]).toBe(170);

        // Untouched middle gap on row 12 stays bit-exact 200
        expect(nv12[12 * w + 40]).toBe(200);

        // Opaque white block on row 12 -> Y=255, U=128, V=128
        expect(nv12[12 * w + 4]).toBe(255);
        expect(nv12[ySize + 6 * w + 4]).toBe(128);
        expect(nv12[ySize + 6 * w + 5]).toBe(128);

        // Semi-transparent black (alpha=128) on Y=200 -> ~100, U=(90+128)/2=109, V=(170+128)/2=149
        expect(nv12[12 * w + 100]).toBeGreaterThanOrEqual(98);
        expect(nv12[12 * w + 100]).toBeLessThanOrEqual(102);
        expect(nv12[ySize + 6 * w + 100]).toBeGreaterThanOrEqual(107);
        expect(nv12[ySize + 6 * w + 100]).toBeLessThanOrEqual(111);
        expect(nv12[ySize + 6 * w + 101]).toBeGreaterThanOrEqual(147);
        expect(nv12[ySize + 6 * w + 101]).toBeLessThanOrEqual(151);
    });

    it('blends I420 (3-plane) buffers accurately with studio range', () => {
        const w = 8;
        const h = 4;
        const rgba = new Uint8ClampedArray(w * h * 4);
        for (let i = 0; i < w * h * 4; i += 4) {
            rgba[i] = 255;
            rgba[i + 1] = 255;
            rgba[i + 2] = 255;
            rgba[i + 3] = 255;
        }
        const packed = buildPackedYuvOverlay(rgba, w, h, false, 'bt709');
        expect(packed).not.toBeNull();

        const ySize = w * h;
        const planeSize = (w >> 1) * (h >> 1);
        const i420 = new Uint8Array(ySize + planeSize * 2);
        i420.fill(50, 0, ySize);
        i420.fill(60, ySize, ySize + planeSize);
        i420.fill(200, ySize + planeSize);

        const layout: PlaneLayout[] = [
            { offset: 0, stride: w },
            { offset: ySize, stride: w >> 1 },
            { offset: ySize + planeSize, stride: w >> 1 },
        ];

        blendPackedYuvOverlay(i420, 'I420', layout, packed!);

        // Studio white Y = 16 + 219 = 235; U = 128; V = 128
        expect(i420[0]).toBe(235);
        expect(i420[ySize]).toBe(128);
        expect(i420[ySize + planeSize]).toBe(128);
    });

    it('clones decoded frame directly when telemetry is null (zero-copy passthrough)', async () => {
        const cloned = { id: 'cloned-frame' } as unknown as VideoFrame;
        const frame = {
            format: 'NV12',
            codedWidth: 64,
            codedHeight: 64,
            visibleRect: { x: 0, y: 0, width: 64, height: 64 },
            colorSpace: { primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'bt709', fullRange: true },
            copyTo: vi.fn(),
            allocationSize: vi.fn(),
            clone: vi.fn().mockReturnValue(cloned),
        } as unknown as VideoFrame;

        const origOffscreen = globalThis.OffscreenCanvas;
        const origVideoFrame = globalThis.VideoFrame;
        vi.stubGlobal('OffscreenCanvas', class {});
        vi.stubGlobal('VideoFrame', class {});
        try {
            const compositor = createYuvOverlayCompositor({
                displayWidth: 64,
                displayHeight: 64,
                rotation: 0,
                config: { templateId: 'horizon' } as any,
            });
            const result = await compositor.tryCompositeFrame(frame, null, {});
            expect(result).toBe(cloned);
            expect(frame.copyTo).not.toHaveBeenCalled();
        } finally {
            globalThis.OffscreenCanvas = origOffscreen;
            globalThis.VideoFrame = origVideoFrame;
        }
    });
});
