/// <reference types="vite/client" />
import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { createHead } from '@unhead/vue/client';
import App from './App.vue';
import router from './router';
import './style.css';
import { useFilesStore, useProcessingStore, useSettingsStore, useSyncStore } from './stores';
import { isSimulatedProcessing } from './modules/processingSimulation';

async function bootstrap(): Promise<void> {
    // Capture simulated E2E mode before the router normalizes the URL.
    const simulated = isSimulatedProcessing();

    const app = createApp(App);
    const pinia = createPinia();
    const head = createHead();
    const processingStore = useProcessingStore(pinia);

    app.use(pinia);
    app.use(router);
    app.use(head);

    // Expose stores for E2E testing when explicitly enabled
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has('e2e')) {
        (window as unknown as { __e2eStores?: unknown }).__e2eStores = {
            files: useFilesStore(pinia),
            sync: useSyncStore(pinia),
            processing: processingStore,
            settings: useSettingsStore(pinia),
        };
    }

    await processingStore.restorePersistedResult();

    app.mount('#app');

    // Direct WebMCP page tools, behind the release flag. Dynamic imports
    // keep the adapter out of the default bundle and off the startup path:
    // a missing or incompatible browser API never blocks the app.
    if (import.meta.env.VITE_WEBMCP === 'true' && !simulated) {
        void (async () => {
            try {
                await router.isReady();
                const [{ installWebMcp }, { createProjectSession }, { useExportJob }, { useProjectPreview }] =
                    await Promise.all([
                        import('./modules/webmcp/register'),
                        import('./modules/webmcp/project'),
                        import('./composables/useExportJob'),
                        import('./composables/useProjectPreview'),
                    ]);
                const session = createProjectSession({
                    router,
                    files: useFilesStore(pinia),
                    settings: useSettingsStore(pinia),
                    sync: useSyncStore(pinia),
                    processing: processingStore,
                    preview: useProjectPreview(pinia),
                    jobs: useExportJob(pinia),
                });
                const dispose = installWebMcp(session, { enabled: true });
                import.meta.hot?.dispose(() => {
                    session.dispose();
                    dispose();
                });
            } catch {
                // WebMCP is a progressive enhancement only.
            }
        })();
    }
}

void bootstrap();
