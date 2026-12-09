/// <reference types="vite/client" />

interface ImportMetaEnv {
    readonly VITE_SUPABASE_URL: string;
    readonly VITE_SUPABASE_ANON_KEY: string;
}
interface ImportMeta {
    readonly env: ImportMetaEnv;
}

/**
 * 后台程序版本（构建时间 + 代码提交号），由 vite.config.ts 的 define 注入。
 * 只给侧栏底部那一行看：后台是单页应用，旧标签页不会自己换新程序，
 * 有这一行就能一眼分清「没上线」和「你看到的是旧版」。
 */
declare const __ADMIN_BUILD__: string;
