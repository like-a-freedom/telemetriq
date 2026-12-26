import { getAllTemplateMetadata } from '../templates';
import {
    METRICS_IN_ORDER,
    OVERLAY_POSITIONS,
    isNamedTemplateId,
} from '../previewSettings';
import type {
    OverlayChoice,
    SyncChoice,
} from '../previewSettings';
import type { MetricType } from '../templates';

/** The seven stable WebMCP tool names exposed to agents. */
export const TOOL_NAMES = [
    'inspect_project',
    'list_overlay_templates',
    'open_preview',
    'configure_preview',
    'start_export',
    'cancel_export',
    'prepare_download',
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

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

export type ValidatedCall =
    | { ok: true; name: 'inspect_project'; jobId?: string }
    | { ok: true; name: 'list_overlay_templates' }
    | { ok: true; name: 'open_preview'; revision: string }
    | {
        ok: true;
        name: 'configure_preview';
        revision: string;
        overlay?: OverlayChoice;
        sync?: SyncChoice;
    }
    | {
        ok: true;
        name: 'start_export';
        revision: string;
        requestId: string;
        allowPartial: boolean;
        allowSyncWarning: boolean;
        allowMissing: boolean;
    }
    | { ok: true; name: 'cancel_export'; jobId: string }
    | { ok: true; name: 'prepare_download'; jobId: string };

export type ParseResult = ValidatedCall | ToolFailure;

export interface ToolDescriptor {
    name: ToolName;
    description: string;
    inputSchema: Record<string, unknown>;
    readOnlyHint?: true;
}

const ID_MAX_LENGTH = 128;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

/** Closed-object check: no ignored keys, no prototype-pollution keys. */
function hasClosedKeys(
    value: Record<string, unknown>,
    allowed: readonly string[],
    required: readonly string[],
): boolean {
    for (const key of Object.keys(value)) {
        if (!allowed.includes(key)) return false;
    }
    return required.every((key) => key in value);
}

function isIdString(value: unknown): value is string {
    return typeof value === 'string' && value.length >= 1 && value.length <= ID_MAX_LENGTH;
}

function parseMetrics(value: unknown): MetricType[] | null {
    if (!Array.isArray(value) || value.length === 0) return null;
    const metrics: MetricType[] = [];
    for (const item of value) {
        if (typeof item !== 'string' || !METRICS_IN_ORDER.includes(item as MetricType)) {
            return null;
        }
        if (metrics.includes(item as MetricType)) return null;
        metrics.push(item as MetricType);
    }
    return metrics;
}

function parseSyncChoice(value: unknown): SyncChoice | null | undefined {
    if (value === undefined) return undefined;
    if (!isPlainObject(value)) return null;
    if (!hasClosedKeys(value, ['mode', 'offsetSeconds'], ['mode'])) return null;

    if (value.mode === 'auto') {
        return 'offsetSeconds' in value ? null : { mode: 'auto' };
    }
    if (value.mode === 'offset') {
        const offset = value.offsetSeconds;
        if (typeof offset !== 'number' || !Number.isFinite(offset)) return null;
        return { mode: 'offset', offsetSeconds: offset === 0 ? 0 : offset };
    }
    return null;
}

const invalid = (): ToolFailure => makeFailure('INVALID_INPUT');

/**
 * Strict runtime validation of a tool call. Closed JSON objects only:
 * required fields, exact types, finite numbers, no coercion, no extra keys.
 * Returns a ToolFailure (never echoes untrusted input back).
 */
export function parseCall(name: string, raw: unknown): ParseResult {
    if (!(TOOL_NAMES as readonly string[]).includes(name)) return invalid();
    if (!isPlainObject(raw)) return invalid();

    const toolName = name as ToolName;
    switch (toolName) {
        case 'inspect_project': {
            if (!hasClosedKeys(raw, ['jobId'], [])) return invalid();
            if (raw.jobId !== undefined && !isIdString(raw.jobId)) return invalid();
            return raw.jobId === undefined
                ? { ok: true, name: toolName, jobId: undefined }
                : { ok: true, name: toolName, jobId: raw.jobId };
        }
        case 'list_overlay_templates': {
            if (!hasClosedKeys(raw, [], [])) return invalid();
            return { ok: true, name: toolName };
        }
        case 'open_preview': {
            if (!hasClosedKeys(raw, ['revision'], ['revision']) || !isIdString(raw.revision)) {
                return invalid();
            }
            return { ok: true, name: toolName, revision: raw.revision };
        }
        case 'configure_preview': {
            if (!hasClosedKeys(raw, ['revision', 'overlay', 'sync'], ['revision'])) {
                return invalid();
            }
            if (!isIdString(raw.revision)) return invalid();
            if (raw.overlay === undefined && raw.sync === undefined) return invalid();

            let overlay: OverlayChoice | undefined;
            if (raw.overlay !== undefined) {
                if (!isPlainObject(raw.overlay)) return invalid();
                if (!hasClosedKeys(raw.overlay, ['templateId', 'metrics', 'position'], ['templateId', 'metrics'])) {
                    return invalid();
                }
                if (typeof raw.overlay.templateId !== 'string' || raw.overlay.templateId.length === 0) {
                    return invalid();
                }
                if (!isNamedTemplateId(raw.overlay.templateId)) {
                    return makeFailure('UNKNOWN_TEMPLATE');
                }
                const metrics = parseMetrics(raw.overlay.metrics);
                if (!metrics) return invalid();
                if (
                    raw.overlay.position !== undefined
                    && !OVERLAY_POSITIONS.includes(raw.overlay.position as never)
                ) {
                    return invalid();
                }
                overlay = {
                    templateId: raw.overlay.templateId,
                    metrics,
                    ...(raw.overlay.position === undefined
                        ? {}
                        : { position: raw.overlay.position as OverlayChoice['position'] }),
                };
            }

            const sync = parseSyncChoice(raw.sync);
            if (sync === null) return invalid();

            return {
                ok: true,
                name: toolName,
                revision: raw.revision,
                ...(overlay ? { overlay } : {}),
                ...(sync ? { sync } : {}),
            };
        }
        case 'start_export': {
            if (
                !hasClosedKeys(
                    raw,
                    ['revision', 'requestId', 'allowPartial', 'allowSyncWarning', 'allowMissing'],
                    ['revision', 'requestId'],
                )
            ) {
                return invalid();
            }
            if (!isIdString(raw.revision)) return invalid();
            if (typeof raw.requestId !== 'string' || !REQUEST_ID_PATTERN.test(raw.requestId)) {
                return invalid();
            }
            for (const flag of ['allowPartial', 'allowSyncWarning', 'allowMissing'] as const) {
                if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') return invalid();
            }
            return {
                ok: true,
                name: toolName,
                revision: raw.revision,
                requestId: raw.requestId,
                allowPartial: raw.allowPartial === true,
                allowSyncWarning: raw.allowSyncWarning === true,
                allowMissing: raw.allowMissing === true,
            };
        }
        case 'cancel_export': {
            if (!hasClosedKeys(raw, ['jobId'], ['jobId']) || !isIdString(raw.jobId)) {
                return invalid();
            }
            return { ok: true, name: toolName, jobId: raw.jobId };
        }
        case 'prepare_download': {
            if (!hasClosedKeys(raw, ['jobId'], ['jobId']) || !isIdString(raw.jobId)) {
                return invalid();
            }
            return { ok: true, name: toolName, jobId: raw.jobId };
        }
        default:
            return invalid();
    }
}

function objectSchema(
    properties: Record<string, unknown>,
    required: string[],
): Record<string, unknown> {
    return { type: 'object', additionalProperties: false, required, properties };
}

export function makeDescriptors(): ToolDescriptor[] {
    const idSchema = { type: 'string', minLength: 1, maxLength: ID_MAX_LENGTH };
    const templateIds = getAllTemplateMetadata().map((meta) => meta.id);

    const overlaySchema = objectSchema(
        {
            templateId: { type: 'string', enum: templateIds },
            metrics: {
                type: 'array',
                minItems: 1,
                uniqueItems: true,
                items: { type: 'string', enum: [...METRICS_IN_ORDER] },
            },
            position: { type: 'string', enum: [...OVERLAY_POSITIONS] },
        },
        ['templateId', 'metrics'],
    );

    const syncSchema = objectSchema(
        {
            mode: { type: 'string', enum: ['auto', 'offset'] },
            offsetSeconds: { type: 'number' },
        },
        ['mode'],
    );

    const flagSchema = { type: 'boolean' };

    return [
        {
            name: 'inspect_project',
            description:
                'Read the current Telemetriq project state: phase, revision, loaded file status, preview sync and overlay summary, or one export job status. Read-only; does not change anything.',
            inputSchema: objectSchema({ jobId: idSchema }, []),
            readOnlyHint: true,
        },
        {
            name: 'list_overlay_templates',
            description:
                'List bundled overlay templates in selector order with the metrics each supports, requires, and whether it supports positioning. Read-only.',
            inputSchema: objectSchema({}, []),
            readOnlyHint: true,
        },
        {
            name: 'open_preview',
            description:
                'Open the preview for the loaded video and GPX pair using the current revision. Prepares the timeline and runs automatic synchronization. Returns phase "opening"; call inspect_project until phase is "preview".',
            inputSchema: objectSchema({ revision: idSchema }, ['revision']),
        },
        {
            name: 'configure_preview',
            description:
                'Change overlay template/metrics/position and/or synchronization (auto or explicit offset in seconds) atomically using the current revision. Provide at least one change group. Returns the new revision and effective preview state.',
            inputSchema: objectSchema(
                { revision: idSchema, overlay: overlaySchema, sync: syncSchema },
                ['revision'],
            ),
        },
        {
            name: 'start_export',
            description:
                'Start rendering the configured overlay into a new MP4 using the current revision and a client-chosen requestId. Repeating the same requestId with the same flags recovers the same job. Optional allowPartial, allowSyncWarning and allowMissing permit known gaps.',
            inputSchema: objectSchema(
                {
                    revision: idSchema,
                    requestId: { type: 'string', pattern: REQUEST_ID_PATTERN.source },
                    allowPartial: flagSchema,
                    allowSyncWarning: flagSchema,
                    allowMissing: flagSchema,
                },
                ['revision', 'requestId'],
            ),
        },
        {
            name: 'cancel_export',
            description:
                'Cancel the active export job by jobId. Returns phase "cancelling" while stopping, or the already-terminal phase.',
            inputSchema: objectSchema({ jobId: idSchema }, ['jobId']),
        },
        {
            name: 'prepare_download',
            description:
                'Prepare browser download of a finished export job. Opens the result page if needed and returns a selector for the job-bound download link plus byte size. Does not start a download by itself.',
            inputSchema: objectSchema({ jobId: idSchema }, ['jobId']),
        },
    ];
}
