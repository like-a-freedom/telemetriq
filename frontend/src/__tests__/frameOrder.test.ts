import { describe, expect, it, vi } from 'vitest';
import { createFrameOrder } from '../modules/videoProcessing/frameOrder';

function sample(cts: number) {
    return { cts, dts: 0, timescale: 60, duration: 1, data: new ArrayBuffer(0), is_rap: false };
}

function frame(cts: number) {
    return { timestamp: Math.round(cts / 60 * 1e6), close: vi.fn() } as unknown as VideoFrame;
}

describe('presentation order before overlay rendering', () => {
    it('reorders iPhone B-frames around a keyframe without changing timestamps', () => {
        const input = [56, 54, 53, 55, 60, 58, 57, 59];
        const output: number[] = [];
        const order = createFrameOrder(input.map(sample), f => output.push(f.timestamp));
        for (const n of input) order.push(frame(n));
        expect(output).toEqual([53, 54, 55, 56, 57, 58, 59, 60].map(n => frame(n).timestamp));
    });

    it('passes display-order frames immediately and drains after missing samples', () => {
        const emit = vi.fn();
        const order = createFrameOrder([0, 3, 1, 2].map(sample), emit);
        order.push(frame(0));
        expect(emit).toHaveBeenCalledOnce();
        order.push(frame(3));
        order.push(frame(2));
        order.flush();
        expect(emit.mock.calls.map(([f]) => f.timestamp)).toEqual([0, 33333, 50000]);
    });

    it('releases pending frames on cancellation without closing submitted frames', () => {
        const order = createFrameOrder([0, 2, 1].map(sample), vi.fn());
        const first = frame(0);
        const pending = frame(2);
        order.push(first);
        order.push(pending);
        order.close();
        expect(pending.close).toHaveBeenCalledOnce();
        expect(first.close).not.toHaveBeenCalled();
    });

    it('passes frames immediately when samples are empty or exhausted', () => {
        const emptyEmit = vi.fn();
        const emptyOrder = createFrameOrder([], emptyEmit);
        emptyOrder.push(frame(0));
        emptyOrder.push(frame(1));
        expect(emptyEmit).toHaveBeenCalledTimes(2);

        const extraEmit = vi.fn();
        const extraOrder = createFrameOrder([0].map(sample), extraEmit);
        extraOrder.push(frame(0));
        extraOrder.push(frame(1));
        extraOrder.push(frame(2));
        expect(extraEmit.mock.calls.map(([f]) => f.timestamp)).toEqual([0, 16667, 33333]);
    });

    it('does not stall on 1us decoder round-down drift', () => {
        const emit = vi.fn();
        const order = createFrameOrder([0, 1, 2, 3].map(sample), emit);
        order.push({ timestamp: 0, close: vi.fn() } as unknown as VideoFrame);
        // Expected 16667, decoder rounded down to 16666.
        order.push({ timestamp: 16666, close: vi.fn() } as unknown as VideoFrame);
        order.push({ timestamp: 33333, close: vi.fn() } as unknown as VideoFrame);
        order.push({ timestamp: 50000, close: vi.fn() } as unknown as VideoFrame);
        expect(emit.mock.calls.map(([f]) => f.timestamp)).toEqual([0, 16666, 33333, 50000]);
    });

    it('does not skip closely spaced 1us timestamps', () => {
        const tightSamples = [0, 1, 2].map(cts => ({
            cts, dts: 0, timescale: 1_000_000, duration: 1, data: new ArrayBuffer(0), is_rap: false,
        }));
        const emit = vi.fn();
        const order = createFrameOrder(tightSamples, emit);
        order.push({ timestamp: 0, close: vi.fn() } as unknown as VideoFrame);
        order.push({ timestamp: 2, close: vi.fn() } as unknown as VideoFrame);
        expect(emit.mock.calls.map(([f]) => f.timestamp)).toEqual([0]);
        order.push({ timestamp: 1, close: vi.fn() } as unknown as VideoFrame);
        expect(emit.mock.calls.map(([f]) => f.timestamp)).toEqual([0, 1, 2]);
    });

    it('bounds pending GPU frames to 8 when a frame is dropped mid-stream', () => {
        const emit = vi.fn();
        const order = createFrameOrder(Array.from({ length: 12 }, (_, i) => sample(i)), emit);
        // Missing sample 0: buffers up to 8 frames, then emits 1..9 in order on the 9th push.
        for (let i = 1; i <= 8; i++) order.push(frame(i));
        expect(emit).toHaveBeenCalledTimes(0);
        order.push(frame(9));
        expect(emit.mock.calls.map(([f]) => f.timestamp)).toEqual(
            [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => frame(n).timestamp),
        );
    });
});
