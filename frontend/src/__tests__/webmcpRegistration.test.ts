import { describe, it, expect, beforeEach, vi } from 'vitest';
import { installWebMcp } from '../modules/webmcp/register';
import { TOOL_NAMES } from '../modules/webmcp/contract';

interface RegisteredTool {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: { readOnlyHint?: boolean };
    execute: (input: unknown, context?: { signal?: AbortSignal }) => Promise<string>;
}

function makeFakeModelContext() {
    const calls: Array<{ tool: RegisteredTool; signal?: AbortSignal }> = [];
    const state = { failOn: -1 };
    return {
        calls,
        state,
        registerTool: vi.fn((tool: RegisteredTool, options?: { signal?: AbortSignal }) => {
            if (calls.length === state.failOn) {
                return Promise.reject(new Error('registration refused'));
            }
            calls.push({ tool, signal: options?.signal });
            return Promise.resolve(undefined);
        }),
        waitForToolsUntil: vi.fn((_p: Promise<unknown>) => undefined),
    };
}

function makeFakeWindow(isTopLevel = true) {
    const listeners = new Map<string, Array<(e: { persisted?: boolean }) => void>>();
    const win = {
        self: {},
        top: {},
        isSecureContext: true,
        addEventListener: (type: string, cb: (e: { persisted?: boolean }) => void) => {
            const list = listeners.get(type) ?? [];
            list.push(cb);
            listeners.set(type, list);
        },
        removeEventListener: (type: string, cb: (e: { persisted?: boolean }) => void) => {
            listeners.set(type, (listeners.get(type) ?? []).filter(listener => listener !== cb));
        },
        emit: (type: string, event: { persisted?: boolean } = {}) => {
            for (const cb of listeners.get(type) ?? []) cb(event);
        },
        listenerCount: (type: string) => (listeners.get(type) ?? []).length,
    };
    if (!isTopLevel) win.top = {};
    // top-level only when self === top
    if (isTopLevel) win.top = win.self;
    return win;
}

interface FakeSession {
    dispatch: ReturnType<typeof vi.fn>;
}

function makeSession(): FakeSession {
    return {
        dispatch: vi.fn(async (name: string, input: unknown) => ({
            ok: true,
            echo: name,
            input,
        })),
    };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle() {
    await tick();
    await tick();
}

describe('installWebMcp', () => {
    let session: FakeSession;

    beforeEach(() => {
        session = makeSession();
    });

    it('registers nothing when the release flag is off', async () => {
        const modelContext = makeFakeModelContext();
        const dispose = installWebMcp(session, {
            enabled: false,
            modelContext,
            window: makeFakeWindow(),
        });
        await settle();
        expect(modelContext.calls).toHaveLength(0);
        dispose();
    });

    it('registers nothing without modelContext support, in iframes, or simulated mode', async () => {
        const noSupport = installWebMcp(session, {
            enabled: true,
            modelContext: null,
            window: makeFakeWindow(),
        });
        await settle();
        noSupport();

        const iframeContext = makeFakeModelContext();
        const iframeWin = makeFakeWindow(false);
        installWebMcp(session, {
            enabled: true,
            modelContext: iframeContext,
            window: iframeWin,
        })();
        await settle();
        expect(iframeContext.calls).toHaveLength(0);

        const simulatedContext = makeFakeModelContext();
        installWebMcp(session, {
            enabled: true,
            modelContext: simulatedContext,
            isSimulated: true,
            window: makeFakeWindow(),
        })();
        await settle();
        expect(simulatedContext.calls).toHaveLength(0);

        const insecureContext = makeFakeModelContext();
        const insecureWin = { ...makeFakeWindow(), isSecureContext: false };
        installWebMcp(session, {
            enabled: true,
            modelContext: insecureContext,
            window: insecureWin,
        })();
        await settle();
        expect(insecureContext.calls).toHaveLength(0);
    });

    it('registers all seven tools once with read-only annotations only on reads', async () => {
        const modelContext = makeFakeModelContext();
        const dispose = installWebMcp(session, {
            enabled: true,
            modelContext,
            window: makeFakeWindow(),
        });
        await settle();

        expect(modelContext.calls.map((c) => c.tool.name)).toEqual([...TOOL_NAMES]);
        for (const call of modelContext.calls) {
            const isRead = call.tool.name === 'inspect_project' || call.tool.name === 'list_overlay_templates';
            expect(call.tool.annotations?.readOnlyHint ?? false).toBe(isRead);
            expect(call.tool.inputSchema.additionalProperties).toBe(false);
        }
        expect(modelContext.waitForToolsUntil).toHaveBeenCalled();
        dispose();
    });

    it('delegates execute calls to the session and returns JSON text', async () => {
        const modelContext = makeFakeModelContext();
        installWebMcp(session, {
            enabled: true,
            modelContext,
            window: makeFakeWindow(),
        });
        await settle();

        const inspect = modelContext.calls.find((c) => c.tool.name === 'inspect_project')!;
        const output = await inspect.tool.execute({ jobId: 'job-1' });
        expect(session.dispatch).toHaveBeenCalledWith('inspect_project', { jobId: 'job-1' });
        expect(JSON.parse(output)).toMatchObject({ ok: true, echo: 'inspect_project' });
    });

    it('aborts the whole group when the third registration fails', async () => {
        const modelContext = makeFakeModelContext();
        modelContext.state.failOn = 2;
        const dispose = installWebMcp(session, {
            enabled: true,
            modelContext,
            window: makeFakeWindow(),
        });
        await settle();

        // First two registrations share the group signal; failure aborts it.
        expect(modelContext.calls[0]!.signal?.aborted).toBe(true);
        expect(modelContext.calls[1]!.signal?.aborted).toBe(true);

        // Stale executes stay inert.
        const output = await modelContext.calls[0]!.tool.execute({});
        expect(JSON.parse(output)).toMatchObject({ ok: false, code: 'NOT_READY' });
        expect(session.dispatch).not.toHaveBeenCalled();
        expect(() => dispose()).not.toThrow();
    });

    it('makes callbacks inert after dispose', async () => {
        const modelContext = makeFakeModelContext();
        const dispose = installWebMcp(session, {
            enabled: true,
            modelContext,
            window: makeFakeWindow(),
        });
        await settle();
        const tool = modelContext.calls[0]!.tool;

        dispose();
        expect(modelContext.calls[0]!.signal?.aborted).toBe(true);

        const output = await tool.execute({});
        expect(JSON.parse(output).ok).toBe(false);
        expect(session.dispatch).not.toHaveBeenCalled();
    });

    it('rebinds once after BFCache restoration but not after manual dispose', async () => {
        const modelContext = makeFakeModelContext();
        const win = makeFakeWindow();
        const dispose = installWebMcp(session, {
            enabled: true,
            modelContext,
            window: win,
        });
        await settle();
        expect(modelContext.calls).toHaveLength(7);

        win.emit('pagehide');
        expect(modelContext.calls[0]!.signal?.aborted).toBe(true);

        win.emit('pageshow', { persisted: true });
        await settle();
        expect(modelContext.calls).toHaveLength(14);

        dispose();
        win.emit('pageshow', { persisted: true });
        await settle();
        expect(modelContext.calls).toHaveLength(14);
    });

    it('does not deliver an in-flight reply to a restored document or retain disposed listeners', async () => {
        const win = makeFakeWindow();
        const modelContext = makeFakeModelContext();
        const dispose = installWebMcp(session, { enabled: true, modelContext, window: win });
        await settle();
        const output = modelContext.calls[0]!.tool.execute({});
        win.emit('pagehide');
        win.emit('pageshow', { persisted: true });
        expect(JSON.parse(await output)).toMatchObject({ code: 'NOT_READY' });
        await settle();
        dispose();
        expect(win.listenerCount('pageshow')).toBe(0);
        expect(win.listenerCount('pagehide')).toBe(0);
    });

    it('never throws when registration rejects', async () => {
        const modelContext = makeFakeModelContext();
        modelContext.state.failOn = 0;
        let dispose: (() => void) | undefined;
        expect(() => {
            dispose = installWebMcp(session, {
                enabled: true,
                modelContext,
                window: makeFakeWindow(),
            });
        }).not.toThrow();
        await settle();
        expect(() => dispose?.()).not.toThrow();
    });
});
