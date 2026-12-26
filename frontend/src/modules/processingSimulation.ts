/**
 * Simulated processing exists only for dev E2E fixtures. Production builds
 * always run the real processor even with `?e2e` present, and WebMCP tools
 * are never exposed in simulated mode (enforced at registration).
 */
export function isSimulatedProcessing(): boolean {
    if (!import.meta.env.DEV) return false;
    if (typeof window === 'undefined') return false;
    return new URLSearchParams(window.location.search).has('e2e')
        || window.sessionStorage.getItem('e2e-mode') === '1';
}
