import { ref, onUnmounted, getCurrentInstance } from 'vue';

/** Lifecycle hooks only exist inside a component setup; stores opt out. */
function onComponentUnmounted(callback: () => void): void {
    if (getCurrentInstance()) {
        onUnmounted(callback);
    }
}

export function useWakeLock() {
    const isSupported = 'wakeLock' in navigator;
    const isActive = ref(false);
    let sentinel: WakeLockSentinel | null = null;
    let visibilityListenerRegistered = false;
    let wakeLockHeld = false;

    let generation = 0;

    async function request(): Promise<void> {
        if (!isSupported || sentinel) return;
        const token = ++generation;
        try {
            const granted = await navigator.wakeLock.request('screen');
            if (token !== generation) {
                await granted.release();
                return;
            }
            sentinel = granted;
            isActive.value = true;
            wakeLockHeld = true;
            granted.addEventListener('release', () => {
                if (sentinel !== granted) return;
                sentinel = null;
                isActive.value = false;
            });
        } catch {
            // The browser may deny a screen lock.
        }
    }

    async function release(): Promise<void> {
        generation += 1;
        wakeLockHeld = false;
        const held = sentinel;
        sentinel = null;
        isActive.value = false;
        try {
            await held?.release();
        } catch {
            // Already released by the browser.
        }
    }

    function handleVisibilityChange(): void {
        // Reacquire only if we had the lock before and lost it
        if (document.visibilityState === 'visible' && wakeLockHeld && !sentinel) {
            void request();
        }
    }

    /**
     * Register a one-time visibility change listener for wake lock reacquisition.
     * Safe to call multiple times — only registers once.
     */
    function ensureVisibilityListener(): void {
        if (visibilityListenerRegistered) return;
        visibilityListenerRegistered = true;
        document.addEventListener('visibilitychange', handleVisibilityChange);

        onComponentUnmounted(() => {
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        });
    }

    onComponentUnmounted(() => {
        void release();
    });

    return {
        isSupported,
        isActive,
        request,
        release,
        ensureVisibilityListener,
    };
}
