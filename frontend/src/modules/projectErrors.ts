import type { MetricType } from './templates';

export type ToolFailureCode =
    | 'INVALID_INPUT'
    | 'UNKNOWN_TEMPLATE'
    | 'UNSUPPORTED_METRICS'
    | 'REQUIRED_METRICS'
    | 'UNSUPPORTED_POSITION'
    | 'FILE_INVALID'
    | 'TRACK_INVALID'
    | 'NOT_READY'
    | 'STALE_REVISION'
    | 'BUSY'
    | 'WRONG_PHASE'
    | 'REQUEST_CONFLICT'
    | 'SYNC_REQUIRED'
    | 'NO_OVERLAP'
    | 'SYNC_WARNING'
    | 'PARTIAL_COVERAGE'
    | 'MISSING_METRICS'
    | 'JOB_EXPIRED'
    | 'JOB_NOT_FOUND'
    | 'PROCESSING_FAILED'
    | 'RESULT_UNAVAILABLE'
    | 'INTERNAL';

export type NextAction =
    | 'CHECK_SCHEMA'
    | 'REPLACE_INPUT'
    | 'INSPECT_PROJECT'
    | 'SET_SYNC'
    | 'REVIEW_POLICY'
    | 'OPEN_PROJECT'
    | 'USE_UI';

const NEXT_BY_CODE: Record<ToolFailureCode, NextAction> = {
    INVALID_INPUT: 'CHECK_SCHEMA',
    UNKNOWN_TEMPLATE: 'CHECK_SCHEMA',
    UNSUPPORTED_METRICS: 'CHECK_SCHEMA',
    REQUIRED_METRICS: 'CHECK_SCHEMA',
    UNSUPPORTED_POSITION: 'CHECK_SCHEMA',
    FILE_INVALID: 'REPLACE_INPUT',
    TRACK_INVALID: 'REPLACE_INPUT',
    NOT_READY: 'INSPECT_PROJECT',
    STALE_REVISION: 'INSPECT_PROJECT',
    BUSY: 'INSPECT_PROJECT',
    WRONG_PHASE: 'INSPECT_PROJECT',
    REQUEST_CONFLICT: 'INSPECT_PROJECT',
    SYNC_REQUIRED: 'SET_SYNC',
    NO_OVERLAP: 'SET_SYNC',
    SYNC_WARNING: 'REVIEW_POLICY',
    PARTIAL_COVERAGE: 'REVIEW_POLICY',
    MISSING_METRICS: 'REVIEW_POLICY',
    JOB_EXPIRED: 'OPEN_PROJECT',
    JOB_NOT_FOUND: 'OPEN_PROJECT',
    PROCESSING_FAILED: 'USE_UI',
    RESULT_UNAVAILABLE: 'USE_UI',
    INTERNAL: 'USE_UI',
};

export interface ToolFailure {
    ok: false;
    code: ToolFailureCode;
    next: NextAction;
    metrics?: MetricType[];
}

export function makeFailure(code: ToolFailureCode, metrics?: MetricType[]): ToolFailure {
    return metrics && metrics.length > 0
        ? { ok: false, code, next: NEXT_BY_CODE[code], metrics }
        : { ok: false, code, next: NEXT_BY_CODE[code] };
}
