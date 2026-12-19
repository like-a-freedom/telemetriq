import type { Mp4Sample } from '../videoProcessingTypes';
import { sampleTimestampUs } from './frameRendering';

// Some WebKit decoders return B-frames in decode order. Reorder before drawing,
// never after encoding, where the muxer needs dependency order.
export function createFrameOrder(samples: Mp4Sample[], emit: (frame: VideoFrame) => void) {
    const timestamps = samples.map(sampleTimestampUs).sort((a, b) => a - b);
    const pending: VideoFrame[] = [];
    let next = 0;

    function drain(force: boolean) {
        // A missing decoder output must not pin an entire movie in GPU memory.
        while (pending.length) {
            const expected = timestamps[next];
            if (!force && pending.length <= 8 && expected !== undefined && pending[0]!.timestamp > expected) {
                break;
            }
            const frame = pending.shift()!;
            const ts = frame.timestamp;
            if (Number.isFinite(ts)) {
                while (next < timestamps.length && timestamps[next]! < ts) next++;
                if (next < timestamps.length && timestamps[next] === ts) {
                    next++;
                } else if (
                    next < timestamps.length
                    && timestamps[next]! - ts === 1
                    && (next + 1 >= timestamps.length || timestamps[next + 1]! - timestamps[next]! > 2)
                ) {
                    // Absorb 1 us decoder rounding down (e.g. floor vs round) without stalling.
                    next++;
                }
            }
            emit(frame);
        }
    }

    return {
        push(frame: VideoFrame) {
            pending.push(frame);
            if (pending.length > 1) {
                pending.sort((a, b) => {
                    const ta = Number.isFinite(a.timestamp) ? a.timestamp : 0;
                    const tb = Number.isFinite(b.timestamp) ? b.timestamp : 0;
                    return ta - tb;
                });
            }
            drain(false);
        },
        flush() { drain(true); },
        close() {
            for (const frame of pending) frame.close();
            pending.length = 0;
        },
    };
}
