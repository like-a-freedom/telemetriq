import { describe, it, expect } from 'vitest';
import { getTelemetryAtTime } from '../modules/telemetryCore';
import type { TelemetryFrame } from '../core/types';

function createLargeTimeline(count: number): TelemetryFrame[] {
    return Array.from({ length: count }, (_, second) => ({
        timeOffset: second,
        hr: 140 + (second % 20),
        paceSecondsPerKm: 300 + (second % 10),
        speedKmh: 12,
        distanceKm: second * 0.00333,
        elevationM: 100 + (second % 50),
        elapsedTime: `00:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')}`,
        movingTimeSeconds: second,
    }));
}

describe('telemetry lookup complexity and parity', () => {
    it('performs O(log N) indexed lookup without scanning the full timeline per frame', () => {
        const timeline = createLargeTimeline(5_000);
        let elementReads = 0;

        const trackedTimeline = new Proxy(timeline, {
            get(target, prop, receiver) {
                if (typeof prop === 'string' && /^\d+$/.test(prop)) {
                    elementReads += 1;
                }
                return Reflect.get(target, prop, receiver);
            },
        });

        const result = getTelemetryAtTime(trackedTimeline, 2_500.5, 0);

        expect(result).not.toBeNull();
        expect(result?.paceSecondsPerKm).toBeCloseTo(304.5, 1);
        // Binary search (~13 reads) + small backward window (~5 reads) must be vastly below O(N) = 5,000
        expect(elementReads).toBeLessThan(100);
    });

    it('falls back to backward speed median when recent pace samples are missing', () => {
        const timeline: TelemetryFrame[] = [
            { timeOffset: 0, distanceKm: 0, elapsedTime: '00:00:00', movingTimeSeconds: 0, speedKmh: 12 },
            { timeOffset: 1, distanceKm: 0.003, elapsedTime: '00:00:01', movingTimeSeconds: 1, speedKmh: 12 },
            { timeOffset: 2, distanceKm: 0.006, elapsedTime: '00:00:02', movingTimeSeconds: 2, speedKmh: 12 },
        ];

        const result = getTelemetryAtTime(timeline, 1.5, 0);

        expect(result).not.toBeNull();
        // 12 km/h = 300 s/km
        expect(result?.paceSecondsPerKm).toBeCloseTo(300, 1);
    });
});
