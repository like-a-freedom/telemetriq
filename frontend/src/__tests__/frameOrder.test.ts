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
});
