/**
 * Regression tests for pace calculation with real GPX files.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { parseGpx } from '../modules/gpxParser';
import { buildTelemetryTimeline, getTelemetryAtTime } from '../modules/telemetryCore';
import { isStationaryGap } from '../modules/telemetry/pace';

const TEST_DATA_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../test_data');

function resolveFirstExisting(relativePaths: string[]): string | undefined {
    for (const rel of relativePaths) {
        const candidate = path.resolve(TEST_DATA_ROOT, rel);
        if (fs.existsSync(candidate)) return candidate;
    }
    return undefined;
}

const DJI_GPX_PATH = resolveFirstExisting([
    'dji/vertical/dji-track.gpx',
    'dji/dji-track.gpx',
]);
const IPHONE_GPX_PATH = resolveFirstExisting([
    'iphone/example_01/iphone-track.gpx',
    'iphone/iphone-track.gpx',
]);
const SUUNTO_RUNNING_GPX_PATH = resolveFirstExisting([
    'iphone/example_02/suuntoapp-Running-2026-03-08T05-09-23Z-track.gpx',
]);
const SUUNTO_TRAIL_GPX_PATH = resolveFirstExisting([
    'dji/horizontal/suuntoapp-TrailRunning-2026-06-07T08-20-02Z-track.gpx',
]);

const describeWithData = (
    DJI_GPX_PATH || IPHONE_GPX_PATH || SUUNTO_RUNNING_GPX_PATH || SUUNTO_TRAIL_GPX_PATH
) ? describe : describe.skip;

describeWithData('pace real GPX regression', () => {
    (DJI_GPX_PATH ? it : it.skip)('dji track should not produce running pace in walking range (20+ min/km) within active segment', () => {
        const xml = fs.readFileSync(DJI_GPX_PATH!, 'utf-8');
        const gpx = parseGpx(xml);
        const frames = buildTelemetryTimeline(gpx.points);

        const values: number[] = [];
        for (let sec = 5; sec <= 120; sec++) {
            const frame = getTelemetryAtTime(frames, sec + 0.2, 0, 120);
            if (frame?.paceSecondsPerKm !== undefined) {
                values.push(frame.paceSecondsPerKm);
            }
        }

        if (values.length === 0) {
            return;
        }

        const maxPace = Math.max(...values);
        expect(maxPace).toBeLessThan(20 * 60);
    });

    (IPHONE_GPX_PATH ? it : it.skip)('iphone track pace fallback should stay stable within one second', () => {
        const xml = fs.readFileSync(IPHONE_GPX_PATH!, 'utf-8');
        const gpx = parseGpx(xml);
        const frames = buildTelemetryTimeline(gpx.points);

        let checkedSeconds = 0;
        for (let sec = 10; sec <= 30; sec++) {
            const subSecondValues: number[] = [];
            for (const frac of [0.1, 0.35, 0.6, 0.85]) {
                const frame = getTelemetryAtTime(frames, sec + frac, 0, 60);
                if (frame?.paceSecondsPerKm !== undefined) {
                    subSecondValues.push(frame.paceSecondsPerKm);
                }
            }
            if (subSecondValues.length >= 2) {
                checkedSeconds += 1;
                const spread = Math.max(...subSecondValues) - Math.min(...subSecondValues);
                expect(spread).toBeLessThanOrEqual(1);
            }
        }

        expect(checkedSeconds).toBeGreaterThan(0);
    });

    (SUUNTO_RUNNING_GPX_PATH ? it : it.skip)('suunto running track should report paused state (no active pace) during stationary auto-pause stops', () => {
        const xml = fs.readFileSync(SUUNTO_RUNNING_GPX_PATH!, 'utf-8');
        const gpx = parseGpx(xml);
        const frames = buildTelemetryTimeline(gpx.points);

        let checkedStops = 0;
        for (let i = 1; i < gpx.points.length; i += 1) {
            if (!isStationaryGap(gpx.points[i - 1]!, gpx.points[i]!)) continue;
            checkedStops += 1;
            const midTime = (frames[i - 1]!.timeOffset + frames[i]!.timeOffset) / 2;
            const midFrame = getTelemetryAtTime(frames, midTime, 0);
            expect(midFrame).not.toBeNull();
            expect(midFrame!.isPaused).toBe(true);
            expect(midFrame!.paceSecondsPerKm).toBeUndefined();
            expect(midFrame!.speedKmh).toBe(0);
        }

        expect(checkedStops).toBeGreaterThan(0);
    });

    (SUUNTO_TRAIL_GPX_PATH ? it : it.skip)('suunto trail track should never display active pace on paused points or inside stationary gaps', () => {
        const xml = fs.readFileSync(SUUNTO_TRAIL_GPX_PATH!, 'utf-8');
        const gpx = parseGpx(xml);
        const frames = buildTelemetryTimeline(gpx.points);

        for (const frame of frames) {
            if (frame.isPaused) {
                expect(frame.paceSecondsPerKm).toBeUndefined();
                expect(frame.speedKmh).toBe(0);
            }
        }

        let checkedStops = 0;
        for (let i = 1; i < gpx.points.length; i += 1) {
            if (!isStationaryGap(gpx.points[i - 1]!, gpx.points[i]!)) continue;
            checkedStops += 1;
            const midTime = (frames[i - 1]!.timeOffset + frames[i]!.timeOffset) / 2;
            const midFrame = getTelemetryAtTime(frames, midTime, 0);
            expect(midFrame).not.toBeNull();
            expect(midFrame!.isPaused).toBe(true);
            expect(midFrame!.paceSecondsPerKm).toBeUndefined();
            expect(midFrame!.speedKmh).toBe(0);
        }

        expect(checkedStops).toBeGreaterThan(0);
    });
});
