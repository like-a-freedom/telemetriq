import { describe, it, expect, vi } from 'vitest';
import {
    waitForCodecQueues,
    createInFlightSlotGate,
} from '../modules/videoProcessingTypes';

class FakeEventTargetCodec extends EventTarget {
    decodeQueueSize = 0;
    encodeQueueSize = 0;
}

describe('codec backpressure primitives', () => {
    it('wakes up immediately on dequeue event without polling timers', async () => {
        const decoder = new FakeEventTargetCodec();
        const encoder = new FakeEventTargetCodec();
        decoder.decodeQueueSize = 20;
        encoder.encodeQueueSize = 0;

        const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
        const controller = new AbortController();

        const waitPromise = waitForCodecQueues(
            decoder as unknown as VideoDecoder,
            encoder as unknown as VideoEncoder,
            controller.signal,
            12,
        );

        // Drop queue below watermark and fire WebCodecs dequeue event
        decoder.decodeQueueSize = 11;
        decoder.dispatchEvent(new Event('dequeue'));

        await waitPromise;

        // Should have resolved on dequeue without spinning multiple polling timers
        expect(setTimeoutSpy.mock.calls.length).toBeLessThanOrEqual(1);
        setTimeoutSpy.mockRestore();
    });

    it('resolves immediately when aborted and removes dequeue listeners', async () => {
        const decoder = new FakeEventTargetCodec();
        const encoder = new FakeEventTargetCodec();
        decoder.decodeQueueSize = 20;

        const removeDecoderSpy = vi.spyOn(decoder, 'removeEventListener');
        const removeEncoderSpy = vi.spyOn(encoder, 'removeEventListener');
        const controller = new AbortController();

        const waitPromise = waitForCodecQueues(
            decoder as unknown as VideoDecoder,
            encoder as unknown as VideoEncoder,
            controller.signal,
            12,
        );

        controller.abort();
        await waitPromise;

        expect(removeDecoderSpy).toHaveBeenCalledWith('dequeue', expect.any(Function));
        expect(removeEncoderSpy).toHaveBeenCalledWith('dequeue', expect.any(Function));
    });

    it('releases slot gate as soon as one in-flight frame finishes instead of draining to zero', async () => {
        const gate = createInFlightSlotGate(2);
        gate.acquire();
        gate.acquire();
        expect(gate.count).toBe(2);

        let resumed = false;
        const waitPromise = gate.waitForAvailableSlot().then(() => {
            resumed = true;
        });

        await Promise.resolve();
        expect(resumed).toBe(false);

        // Releasing 1 of 2 frames brings count to 1 (< 2) and must wake waiter immediately
        gate.release();
        await waitPromise;

        expect(resumed).toBe(true);
        expect(gate.count).toBe(1);
    });
});
