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
        while (pending.length && (force || pending.length > 8 || pending[0].timestamp <= timestamps[next])) {
            const frame = pending.shift()!;
            while (next < timestamps.length && timestamps[next] < frame.timestamp) next++;
            if (timestamps[next] === frame.timestamp) next++;
            emit(frame);
        }
    }

    return {
        push(frame: VideoFrame) {
            pending.push(frame);
            if (pending.length > 1) pending.sort((a, b) => a.timestamp - b.timestamp);
            drain(false);
        },
        flush() { drain(true); },
        close() {
            for (const frame of pending) frame.close();
            pending.length = 0;
        },
    };
}
