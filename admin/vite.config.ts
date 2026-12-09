import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { execSync } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// 后台 SPA 挂在主站 /admin 路径下，构建产物直接落到前台 dist/admin，
// 由同一个 Cloudflare Pages 项目一并部署（不建第二个 Pages 项目）。

/** 仓库的 public/：Astro 原样发布的静态资源，线上就是这些 URL */
const SITE_PUBLIC = resolve(fileURLToPath(new URL('.', import.meta.url)), '../public');

/** 只代理这几类前缀，别把 vite 自己的模块请求也拦下来 */
const STATIC_PREFIXES = ['/images/', '/favicon', '/icon-', '/apple-touch-icon', '/robots.txt', '/site.webmanifest'];

const MIME: Record<string, string> = {
    '.webp': 'image/webp',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.gif': 'image/gif',
    '.avif': 'image/avif',
    '.ico': 'image/x-icon',
    '.mp4': 'video/mp4',
    '.txt': 'text/plain; charset=utf-8',
    '.webmanifest': 'application/manifest+json',
};

/**
 * 仅 dev 生效：把仓库 public/ 挂到与线上一致的路径上。
 * 媒体库里的站内图存的是 /images/… 相对地址（同源，线上直接可用），
 * 本地 vite 的根却是 admin/，不挂就整片裂图，分不清是数据问题还是环境问题。
 */
function serveSitePublic(): Plugin {
    return {
        name: 'serve-site-public',
        apply: 'serve',
        configureServer(server) {
            server.middlewares.use((req, res, next) => {
                const raw = (req.url ?? '').split('?')[0];
                if (raw.startsWith('/admin') || !STATIC_PREFIXES.some((p) => raw.startsWith(p))) return next();
                let file: string;
                try {
                    file = join(SITE_PUBLIC, decodeURIComponent(raw));
                } catch {
                    return next(); // 非法百分号编码
                }
                // 目录穿越防线 + 只回真文件
                if (!file.startsWith(SITE_PUBLIC + sep) || !existsSync(file) || !statSync(file).isFile()) return next();
                res.setHeader('Content-Type', MIME[extname(file).toLowerCase()] ?? 'application/octet-stream');
                res.setHeader('Cache-Control', 'no-cache');
                createReadStream(file).pipe(res);
            });
        },
    };
}

/*
 * 构建标识，显示在后台侧栏底部。
 *
 * 为什么需要：后台是单页应用，用 # 路由切换页面不会重新拉程序文件，
 * 标签页开得早就一直是旧版 —— 已经有两次「明明上线了却看不到」的排查
 * 实际卡在这里（上线与否只能靠产物里的字符串反查）。留一个用户看得见的
 * 版本号，一句「你左下角显示的是什么」就能定性。
 *
 * Cloudflare Pages 构建会注入 CF_PAGES_COMMIT_SHA；本地退回 git；都拿不到就只给时间。
 * 时间按构建机时区（Pages 是 UTC），只用来分先后，不当闹钟看。
 */
function buildTag(): string {
    const fromEnv = (process.env.CF_PAGES_COMMIT_SHA ?? '').slice(0, 7);
    let sha = fromEnv;
    if (!sha) {
        try {
            sha = execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
        } catch {
            sha = '';
        }
    }
    const d = new Date();
    const p = (n: number): string => String(n).padStart(2, '0');
    const stamp = `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    return sha ? `${stamp} \u00b7 ${sha}` : stamp;
}

export default defineConfig({
    plugins: [react(), serveSitePublic()],
    base: '/admin/',
    define: { __ADMIN_BUILD__: JSON.stringify(buildTag()) },
    build: {
        outDir: '../dist/admin',
        emptyOutDir: true,
    },
    server: {
        port: 5175,
    },
});
