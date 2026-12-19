import { describe, expect, it } from 'vitest';
import { hasImplicitAvcRange } from '../modules/videoProcessing/avcRange';

function fromHex(hex: string): Uint8Array {
    return Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16));
}

describe('Safari AVC range metadata', () => {
    it.each([
        '01640034ffe1000b27640034ac56806c01819001000428ee3cb0fdf8f800',
        '0164002affe1000c2764002aac56804403c7974001000428ee3cb0fdf8f800',
    ])('recognizes Safari High Profile SPS without VUI: %s', hex => {
        const bytes = fromHex(hex);
        expect(hasImplicitAvcRange(bytes)).toBe(true);
        expect(hasImplicitAvcRange(bytes.subarray(0, 15))).toBe(false);
    });

    it('does not override explicit VUI, other profiles or missing configuration', () => {
        expect(hasImplicitAvcRange(fromHex('01640034ffe1000b27640034ac56806c0181b0'))).toBe(false);
        expect(hasImplicitAvcRange(fromHex('0142001effe100076742001e95a814'))).toBe(false);
        expect(hasImplicitAvcRange(undefined)).toBe(false);
    });
});
