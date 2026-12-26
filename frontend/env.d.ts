/// <reference types="vite/client" />

interface ImportMetaEnv {
    readonly VITE_WEBMCP?: string;
    readonly VITE_ROUTER_MODE?: string;
    readonly VITE_BASE_PATH?: string;
    readonly VITE_SITE_URL?: string;
}

declare module '*.vue' {
    import type { DefineComponent } from 'vue';
    const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>;
    export default component;
}
