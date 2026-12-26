import { makeDescriptors, makeFailure } from './contract';
import type { ToolDescriptor } from './contract';

export interface RegisteredTool {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: { readOnlyHint?: boolean };
    execute: (input: unknown, context?: { signal?: AbortSignal }) => Promise<string>;
}

/** Narrow local view of the browser WebMCP surface (document.modelContext). */
export interface ModelContextLike {
    registerTool(
        tool: RegisteredTool,
        options?: { signal?: AbortSignal },
    ): Promise<unknown> | unknown;
    waitForToolsUntil?(promise: Promise<unknown>): unknown;
}

export interface WindowLike {
    self: unknown;
    top: unknown;
    /** Explicitly false only outside secure contexts (real browsers). */
    isSecureContext?: boolean;
    removeEventListener?(type: string, listener: (event: { persisted?: boolean }) => void): void;
    addEventListener(
        type: string,
        listener: (event: { persisted?: boolean }) => void,
    ): void;
}

export interface InstallWebMcpOptions {
    /** Release flag; when false nothing registers. */
    enabled?: boolean;
    /** Explicit modelContext (tests); null means unsupported. */
    modelContext?: ModelContextLike | null;
    /** Simulated E2E mode never exposes tools. */
    isSimulated?: boolean;
    window?: WindowLike;
}

type SessionLike = {
    dispatch(name: string, raw: unknown): Promise<Record<string, unknown>>;
};

function detectModelContext(): ModelContextLike | null {
    if (typeof document === 'undefined') return null;
    const candidate = (document as Document & { modelContext?: unknown }).modelContext;
    if (
        candidate
        && typeof candidate === 'object'
        && typeof (candidate as ModelContextLike).registerTool === 'function'
    ) {
        return candidate as ModelContextLike;
    }
    return null;
}

/**
 * Register the seven page tools on the live document (R1–R2).
 *
 * Registration is grouped under one AbortController: if any registration
 * fails the whole group is aborted and stale callbacks stay inert. Calls
 * are rejected with NOT_READY until the group completes. A failed binding
 * never throws into app startup. Returns a disposer immediately.
 */
export function installWebMcp(
    session: SessionLike,
    options: InstallWebMcpOptions = {},
): () => void {
    const enabled = options.enabled ?? true;
    const isSimulated = options.isSimulated ?? false;
    const winCandidate = options.window
        ?? (typeof window !== 'undefined' ? window : undefined);
    const modelContextCandidate = options.modelContext !== undefined
        ? options.modelContext
        : detectModelContext();

    if (
        !enabled
        || isSimulated
        || !winCandidate
        || winCandidate.isSecureContext === false
        || winCandidate.self !== winCandidate.top
        || !modelContextCandidate
    ) {
        return () => {};
    }

    const win: WindowLike = winCandidate;
    const modelContext: ModelContextLike = modelContextCandidate;

    const descriptors: ToolDescriptor[] = makeDescriptors();
    let generation = 0;
    let manuallyDisposed = false;
    let ready = false;
    let controller: AbortController | null = null;

    const failureText = (): string => JSON.stringify(makeFailure('NOT_READY'));

    async function bind(gen: number): Promise<void> {
        ready = false;
        controller = new AbortController();
        const { signal } = controller;
        const activeController = controller;

        try {
            for (const descriptor of descriptors) {
                if (gen !== generation || signal.aborted) return;
                const tool: RegisteredTool = {
                    name: descriptor.name,
                    description: descriptor.description,
                    inputSchema: descriptor.inputSchema,
                    ...(descriptor.readOnlyHint ? { annotations: { readOnlyHint: true } } : {}),
                    execute: async (input: unknown, context?: { signal?: AbortSignal }) => {
                        const active = () => gen === generation && ready && !signal.aborted && !context?.signal?.aborted;
                        if (!active()) return failureText();
                        const result = await session.dispatch(descriptor.name, input ?? {});
                        return active() ? JSON.stringify(result) : failureText();
                    },
                };
                await modelContext.registerTool(tool, { signal });
            }
            if (gen === generation && !signal.aborted) {
                ready = true;
            }
        } catch {
            // Partial failure: abort the whole group, stay inert, never throw.
            if (gen === generation) {
                ready = false;
                if (controller === activeController) {
                    activeController.abort();
                }
            }
        }
    }

    function unbind(): void {
        generation += 1;
        ready = false;
        controller?.abort();
        controller = null;
    }

    const registration = bind(generation);
    if (typeof modelContext.waitForToolsUntil === 'function') {
        try {
            modelContext.waitForToolsUntil(Promise.resolve(registration));
        } catch {
            // Readiness signalling is best-effort.
        }
    }

    function restore(event: { persisted?: boolean }): void {
        if (manuallyDisposed || !event.persisted || controller) return;
        void bind(generation);
    }
    win.addEventListener('pagehide', unbind);
    win.addEventListener('pageshow', restore);

    return () => {
        manuallyDisposed = true;
        win.removeEventListener?.('pagehide', unbind);
        win.removeEventListener?.('pageshow', restore);
        unbind();
    };
}
