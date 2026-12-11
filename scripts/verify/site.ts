/**
 * 发布闸 · 新站自洽校验（全站新写后的日常验收标准）
 *
 * 与 verify:parity 的分工：
 *   verify:parity —— 迁移期对账，拿旧站 171 条 URL 清单要求"一模一样"。旧内容下架
 *                     或新增页面都会让它失败，那是它的本职（迁移已完成，日常别再用）。
 *   verify:site   —— 本脚本，不问"和旧站是否一致"，只问"这个站自己是否自洽"。
 *
 * 检查项（fail 即退出码 1，Action 会拒绝发布）：
 *   1. 每个内容页：title 非空、恰好一个 H1、canonical 存在且等于本站该路径
 *   1b. 属性值里残留的 {expr}（Astro 不插值，得到字面量，构建不报错）
 *   1c. <main> 里必须有 .shell 宽度容器（漏了正文就贴视口左边缘，与页眉页脚对不齐）
 *   1d. 不得出现二次转义（&amp;amp; 这类，页面上会直接显示成「&amp;」）
 *   1e. 文章正文里每个 h2/h3 都必须带锚点 id（漏了目录整块消失、阅读列塌成单轨贴左）
 *   1f. FAQPage 结构化数据里的每一条问答，页面上都必须读得到（否则是 Google 禁止的 FAQ 滥用）
 *   1g. 正文区不得残留 HTML 注释（粘模板带进来的编辑说明会进页面源码）
 *   2. noindex 页不得混进 sitemap；可索引页必须在 sitemap 里（少一条就是少收录）
 *   3. sitemap 里每条 URL 的域名必须是 SITE_ORIGIN，且产物里真有这个文件
 *   4. _redirects 语法：来源不得带 scheme（跨域名 301 在 Pages 层根本无效，必须去 Zone 配）
 *   5. _redirects 的站内目标必须存在（或能被另一条规则接住），避免 301 打到 404
 *   6. 产物里不得出现不该外露的技术栈字样与内部术语（站主要求，防文案复发）
 *   6b. 对外联系邮箱只有一个：sales@cenneticcnc.com（旧地址复发即拦）
 *   提示项（warn，不阻塞）：description 缺失/过短、无 JSON-LD
 *
 *   npm run verify:site
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITE_ORIGIN } from '../migrate/lib/config.ts';
import { htmlToText } from '../../src/lib/html-text.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DIST = join(ROOT, 'dist');
const ORIGIN = new URL(SITE_ORIGIN);

/** 不参与收录对账的工具页：404 响应页与后台 SPA（后台另有 robots Disallow） */
const SKIP_PREFIX = ['/admin/'];
const UTILITY = new Set(['/404.html']);

/*
 * 搜索引擎站长验证文件（Google / Bing / Yandex 的「文件验证」方式）。
 * 它们虽然以 .html 结尾，内容却只有一行纯文本 —— Google 甚至要求正文逐字是
 * 「google-site-verification: <文件名>」，既没有 <title>、H1，也没有 og:image。
 * 按内容页的标准要求它们，验证当天整站发布闸会集体失败。
 *
 * 所以在收集阶段就排除，而不是塞进 UTILITY：UTILITY 页仍然要过 og:image 与
 * 未插值模板检查（那两项对工具页同样适用），验证文件则连那些字段都不该有。
 *
 * 反过来说，这类文件必须公开可取：robots.txt 不得 Disallow 它，否则验证不通过。
 */
const VERIFICATION_FILES = /^\/(google[a-z0-9]{8,}\.html|[Bb]ingSiteAuth[0-9]*\.xml|yandex_[a-z0-9]+\.txt)$/;

const fail: string[] = [];
const warn: string[] = [];

/** dist 里的产物路径 → 站点路径（目录形式补尾斜杠，与 Astro build.format:'directory' 一致） */
function toSitePath(relFromDist: string): string {
    const p = '/' + relFromDist.split(/[\\/]/).join('/');
    return p.endsWith('index.html') ? p.slice(0, -'index.html'.length) : p;
}

function fileFor(sitePath: string): string {
    return sitePath.endsWith('/')
        ? join(DIST, sitePath === '/' ? '' : sitePath, 'index.html')
        : join(DIST, sitePath);
}

/** 读 <meta name="robots"> 的 content，判断是否 noindex */
function isNoindex(html: string): boolean {
    const tag = html.match(/<meta\s[^>]*name="robots"[^>]*>/i)?.[0];
    return !!tag && /noindex/i.test(tag);
}

/**
 * 抓 Astro 的一个静默坑：属性值里的 {…} 不会被动插值。
 *   href="mailto:{siteConfig.email}"   → 原样输出 mailto:{siteConfig.email}
 *   href={`mailto:${x}`} / href={x}     → 才求值
 * 404 页真实踩过（mail 地址成了字面量），构建与页面都不报错，只能从产物里扫。
 * 先剔掉 script/style 块，避开 JSON-LD 与内联 JS 里的合法花括号。
 */
function findRawTemplates(html: string): string[] {
    const body = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '');
    return [...body.matchAll(/\s([a-zA-Z-]+)="([^"]*\{[a-zA-Z_$][^{}]*\}[^"]*)"/g)].map((m) => `${m[1]}="${m[2]}"`);
}

/**
 * 分享图对账。踩过的两个坑都在这里：
 *   1. ogImage 原样透传 → 产出根相对地址，OG 协议要求绝对 URL，JSON-LD 的
 *      ImageObject.url / Article.image 也用它，Google 对相对地址按解析失败处理；
 *   2. 复用 absoluteUrl() 补全 → 它按「目录式页面」加尾斜杠，产出 …/x.webp/ 直接 404。
 * 两种都不会让构建或页面报错，只能从产物反查文件是否真在 dist 里。
 */
/*
 * 图片存储的资产域。与 src/lib/media-url.ts 里的 MEDIA_ORIGIN 必须同值（两处改了不同步，
 * 发布闸就会把正常的分享图判成错误）。
 * 图搬进对象存储后，og/twitter 会指向这里 —— 它属于本站资产而不是第三方图床，
 * 所以按同域处理；但文件不在 dist 里，不能拿去查盘。
 */
const MEDIA_ORIGIN = 'https://media.cennetic.com';

async function checkShareImage(p: string, html: string): Promise<void> {
    const tags: Array<[string, string | undefined]> = [
        ['og:image', html.match(/property="og:image" content="([^"]*)"/)?.[1]],
        ['twitter:image', html.match(/name="twitter:image" content="([^"]*)"/)?.[1]],
    ];
    for (const [name, raw] of tags) {
        if (raw === undefined) {
            if (name === 'og:image') fail.push(`缺 ${name}：${p}`);
            continue;
        }
        let u: URL;
        try {
            u = new URL(raw);
        } catch {
            fail.push(`${name} 不是绝对 URL（OG 协议要求绝对地址）：${p} → ${raw}`);
            continue;
        }
        const isMedia = u.origin === MEDIA_ORIGIN;
        if (u.origin !== ORIGIN.origin && !isMedia) {
            fail.push(`${name} 指向第三方域名，分享图会被抓走：${p} → ${raw}`);
            continue;
        }
        /*
          资产域也不能乱指：路径必须落在桶里真实存在的两个命名空间之一，否则多半是拼接写错了。
           - /images/  迁移与人工语义命名（images/YYYY/MM/… 与 images/products/<slug>/…）
           - /uploads/ 后台媒体库上传（uploads/YYYY/MM/<内容slug>-<时间戳>.webp|jpg），
                       运营新传的产品图就都在这里 —— 上一版只认 images/，
                       于是「后台传完图再点发布」必卡回归闸（2026-12-09 真实遇到）。
        */
        if (isMedia && !/^\/(images|uploads)\//.test(u.pathname)) {
            fail.push(`${name} 在资产域下的路径不在 images/ 或 uploads/ 里，多半是地址拼接错了：${p} → ${raw}`);
            continue;
        }
        if (u.pathname.endsWith('/')) {
            fail.push(`${name} 路径带尾斜杠，图片文件不可能命中：${p} → ${raw}`);
            continue;
        }
        /* 图在对象存储里，本地产物没这个文件，只能靠 verify:live 抽远程可达性 */
        if (isMedia) continue;
        // u.pathname 是百分号编码的，中文文件名必须先还原再查盘，否则真实存在的文件会被误报
        const rel = decodeURIComponent(u.pathname);
        const f = join(DIST, rel);
        if (!existsSync(f) && !existsSync(join(f, 'index.html'))) {
            fail.push(`${name} 指向的产物不存在：${p} → ${raw}`);
        }
    }
}

/**
 * 切出正文那一段：从 class 含指定类名的 <div> 到与之配对的 </div>。
 * 必须在产物里按 div 配对切：整页数标题会把布局自带的 h2（CTA 标题、
 * Related reading）也算进来，它们本来就不该有锚点。
 * 类名按「包含」匹配：布局写的是 class="post-body qf-article-body" 与
 * class="body qf-article-body"，只认开头会漏掉政策页与产品详情区。
 */
function bodyRegion(html: string, className = 'post-body'): string | null {
    const open = html.search(new RegExp(`<div\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"`, 'i'));
    if (open < 0) return null;
    const tagEnd = html.indexOf('>', open);
    if (tagEnd < 0) return null;
    let depth = 1;
    let pos = tagEnd + 1;
    while (depth > 0) {
        const nextOpen = html.indexOf('<div', pos);
        const nextClose = html.indexOf('</div>', pos);
        if (nextClose < 0) return null; // 产物结构已坏，交给其它检查报
        if (nextOpen >= 0 && nextOpen < nextClose) {
            depth++;
            pos = nextOpen + 4;
        } else {
            depth--;
            pos = nextClose + 6;
            if (depth === 0) return html.slice(tagEnd + 1, nextClose);
        }
    }
    return null;
}

async function collectHtml(dir: string, acc: string[]): Promise<void> {
    for (const name of await readdir(dir)) {
        const p = join(dir, name);
        if ((await stat(p)).isDirectory()) await collectHtml(p, acc);
        else if (name.endsWith('.html')) acc.push(toSitePath(p.slice(DIST.length + 1)));
    }
}

async function main(): Promise<void> {
    if (!existsSync(DIST)) {
        console.error('✗ 没有 dist/，请先 npm run build');
        process.exitCode = 1;
        return;
    }

    // ── sitemap ─────────────────────────────────────────────────
    /*
     * Search Console 是用「文件验证」接入的，所有权凭据就是仓库里那一个文件本身。
     * 它被误删时：构建不报错、页面不坏、线上看不出任何异常，直到 Google 下次复查
     * 直接判定站点失去所有权 —— 收录状态与 sitemap 提交记录一起没。这类事故只能
     * 在发布闸里钉住，不能靠「记得别删它」。
     */
    const GSC_FILE = 'googlea0b100c3033918d9.html';
    if (!existsSync(join(DIST, GSC_FILE))) {
        fail.push(`缺 GSC 验证文件 ${GSC_FILE}：Search Console 所有权会失效，收录与 sitemap 提交一起没`);
    }

    const indexPath = join(DIST, 'sitemap-index.xml');
    if (!existsSync(indexPath)) {
        console.error('✗ 缺 dist/sitemap-index.xml（@astrojs/sitemap 没产出？）');
        process.exitCode = 1;
        return;
    }
    const index = await readFile(indexPath, 'utf8');
    const shards = [...index.matchAll(/<loc>([^<]+\.xml)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
    const listed = new Map<string, string>();
    for (const shard of shards) {
        const xml = await readFile(join(DIST, shard), 'utf8');
        for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) {
            const abs = m[1];
            let u: URL;
            try {
                u = new URL(abs);
            } catch {
                fail.push(`sitemap 里有非法 URL：${abs}`);
                continue;
            }
            if (u.host !== ORIGIN.host) fail.push(`sitemap 域名不符：${abs}（应为 ${ORIGIN.host}）`);
            listed.set(u.pathname.endsWith('/') ? u.pathname : `${u.pathname}/`, abs);
        }
    }

    // ── 逐页检查 ────────────────────────────────────────────────
    const found: string[] = [];
    await collectHtml(DIST, found);
    const pages = found.filter((p) => !SKIP_PREFIX.some((s) => p.startsWith(s)) && !VERIFICATION_FILES.test(p));
    const indexable = new Set<string>();

    for (const p of pages) {
        const file = fileFor(p);
        if (!existsSync(file)) {
            fail.push(`sitemap 指向的页没有产物文件：${p}`);
            continue;
        }
        const html = await readFile(file, 'utf8');

        // 本检查故意排在 UTILITY 跳过之前：404 页不参与收录对账，但同样会带未插值模板
        const rawTpl = findRawTemplates(html);
        if (rawTpl.length > 0) {
            fail.push(`属性里的 {…} 未被插值（产出为字面量）：${p} → ${rawTpl.slice(0, 3).join(' | ')}`);
        }

        await checkShareImage(p, html);

        /*
          左右基线。全站约定是 main 全出血、宽度只在 .shell 这一层加一次（见 global.css）。
          内容页都经 PageLayout / ArticleLayout / ArchiveLayout 自动带上，而直接套 BaseLayout
          的页（404，以及以后新增的独立页）需要自己加；漏掉后正文贴到视口左边缘。
          这种错不破坏构建、不报错、只靠肉眼发现，2026-12-09 就是用户看截图报回来的。

          排在 UTILITY 跳过之前：真踩坑的那页恰好就是 404。
        */
        const mainStart = html.indexOf('<main');
        if (mainStart < 0) {
            fail.push(`页面没有 <main> 主体区：${p}`);
        } else {
            const mainEnd = html.indexOf('</main>', mainStart);
            const main = html.slice(mainStart, mainEnd < 0 ? html.length : mainEnd);
            if (!/class="[^"]*\bshell\b/.test(main)) {
                fail.push(`正文缺 .shell 宽度容器，内容会贴视口左边缘：${p}`);
            }
        }

        /*
          二次转义。纯文本字段（标题 / 分类名 / 摘要）本该是字面文本，转义由渲染层做一
          次；只要数据里存了 &amp;，或 HTML 抠成纯文本时漏解实体，产出就写成 &amp;amp;，
          页面上直接显示成「&amp;」。2026-12 实测 60 个页面的目录项中招。

          只认几个典型双逃签名，不误伤正文里合法的 &amp;；真要展示「&amp;」这几个
          字符本身（教程类文章），得在这里加白名单。
        */
        const dbl = html.match(/&amp;(?:amp|lt|gt|quot|apos|nbsp|hellip|#\d+);/gi) ?? [];
        if (dbl.length > 0) {
            fail.push(`疑似二次转义，页面会显示成字面实体：${p} → ${[...new Set(dbl)].slice(0, 3).join(' | ')}`);
        }

        if (UTILITY.has(p)) continue;

        /*
          正文锚点。运营在后台写的正文不带标题 id（只有迁移流水线批量补过），
          靠渲染期 ensureHeadingIds 补上。漏了那一步的后果不是报错而是静默降级：
          目录判定「标题不足 3 条」不输出 → 侧栏消失 → 阅读列塌成单轨贴左，
          右侧空 553px（2026-12-09 就是用户看截图报回来的）。
        */
        const bodyHtml = bodyRegion(html);
        if (bodyHtml) {
            const noId = (bodyHtml.match(/<h[23]\b(?![^>]*\bid=)/gi) ?? []).length;
            if (noId > 0) fail.push(`正文有 ${noId} 个标题没得锚点 id，目录会整块消失：${p}`);
        }

        /*
          正文注释。后台正文是从 WordPress 发布模板整段粘进来的，模板自带一大段
          给编辑看的中文说明（「媒体占位」「YOUR_FEATURED_IMAGE_URL」「如果网站主题
          已经输出文章 H1，删除以下 h1 标签」）。它们不显示在页面上，却会原样进产物，
          客户查看源码就能看到我们的内部流程（实测 78 个页面共 2022 处）。
          渲染期由 stripHtmlComments 剥掉，这条闸门保证它不再回来。
          只查正文区：布局模板里自己的注释（如「主转化入口…」）是合法代码注释。
        */
        for (const cls of ['post-body', 'qf-article-body']) {
            const seg = bodyRegion(html, cls);
            if (!seg) continue;
            const n = (seg.match(/<!--/g) ?? []).length;
            if (n > 0) {
                fail.push(`正文区残留 ${n} 处 HTML 注释（内部说明会进页面源码）：${p}`);
                break;
            }
        }

        /*
          结构化数据必须与可见内容一一对应。后台「FAQ 问答」面板过去只喂给了
          FAQPage JSON-LD，文章页没渲染可见问答 —— 运营写的问答客户看不到，同时
          构成 Google 明确禁止的 FAQ 富结果滥用（资格撤销/手动处罚风险）。

          比对前先剔掉 script/style：JSON-LD 自己就写在 script 里，不剔就是自己匹配自己。
        */
        const visible = htmlToText(html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' '));
        for (const block of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)) {
            let data: unknown;
            try {
                data = JSON.parse(block[1]!);
            } catch {
                fail.push(`JSON-LD 不是合法 JSON：${p}`);
                continue;
            }
            const graph = (data as { '@graph'?: unknown[] })?.['@graph'];
            for (const node of (Array.isArray(graph) ? graph : [data]) as Array<Record<string, unknown>>) {
                if (node['@type'] !== 'FAQPage') continue;
                const items = (node.mainEntity as Array<{ name?: string }>) ?? [];
                for (const it of items) {
                    const q = htmlToText(it.name ?? '');
                    if (q && !visible.includes(q)) {
                        fail.push(`FAQPage 里的问答在页面上看不到：${p} → ${q.slice(0, 60)}`);
                    }
                }
            }
        }

        if (!/<title>[^<]+<\/title>/.test(html)) fail.push(`标题为空：${p}`);

        const h1s = (html.match(/<h1[\s>]/g) ?? []).length;
        if (h1s !== 1) fail.push(`H1 数量应为 1，实际 ${h1s}：${p}`);

        /**
         * 品牌尾巴。formatTitle() 会统一加 “ - Cennetic CNC Machine” 后缀，
         * 内容字段自己再带一份“| Cennetic”就会让 <title> 里品牌出现两遍；
         * 落在 heading 上更糟 —— H1 会直接显示“…| Cennetic”。
         * 尾巴可能来自库里的 title/heading，也可能来自模板手动拼的后缀，
         * 两边都改过一轮，所以只能从产物上卡。
         */
        const titleText = (html.match(/<title>([^<]*)<\/title>/) ?? [])[1] ?? '';
        const h1Text = ((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) ?? [])[1] ?? '')
            .replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        if (/\s[|｜]\s*cennetic/i.test(titleText)) fail.push(`<title> 带品牌尾巴，与站点名后缀重复：${p} → ${titleText}`);
        if (/\s[|｜]\s*cennetic/i.test(h1Text)) fail.push(`H1 带品牌尾巴：${p} → ${h1Text}`);

        const canonical = html.match(/<link rel="canonical" href="([^"]+)"/)?.[1];
        const expect = `${SITE_ORIGIN}${p}`;
        if (canonical !== expect) fail.push(`canonical 不符：${p}  实际=${canonical ?? '无'}  期望=${expect}`);

        if (!/<meta name="description" content="[^"]{20,}"/.test(html)) warn.push(`description 缺失或过短：${p}`);
        if (!/<script type="application\/ld\+json">/.test(html)) warn.push(`无 JSON-LD 结构化数据：${p}`);

        if (isNoindex(html)) {
            if (listed.has(p)) fail.push(`noindex 页却出现在 sitemap：${p}`);
        } else {
            indexable.add(p);
        }
    }

    for (const p of listed.keys()) {
        if (!indexable.has(p) && !pages.includes(p)) fail.push(`sitemap 里有产物中不存在的页：${p}`);
    }
    const omitted = [...indexable].filter((p) => !listed.has(p));
    if (omitted.length > 0) fail.push(`可索引页未进 sitemap ${omitted.length} 个：\n      ${omitted.slice(0, 20).join('\n      ')}`);

    // ── _redirects ─────────────────────────────────────────────
    const redirectsPath = join(ROOT, 'public', '_redirects');
    if (existsSync(redirectsPath)) {
        const lines = (await readFile(redirectsPath, 'utf8')).split(/\r?\n/);
        const sources = new Set<string>();
        const rules: Array<{ from: string; to: string; status: number; line: number }> = [];
        lines.forEach((raw, i) => {
            const line = raw.trim();
            if (!line || line.startsWith('#')) return;
            const [from, to, status] = line.split(/\s+/);
            sources.add(from);
            rules.push({ from, to: to ?? '', status: Number(status ?? 301), line: i + 1 });
        });

        for (const r of rules) {
            // 跨域名跳转写在这里是无效语法：Pages 只按路径匹配来源，请求根本到不了本项目
            if (/^[a-z]+:\/\//i.test(r.from) || r.from.includes('://')) {
                fail.push(`_redirects:${r.line} 来源带协议（跨域名 301 必须去 Cloudflare Zone 配 Redirect Rule）：${r.from}`);
            }
            if (r.status !== 301 && r.status !== 302 && r.status !== 308) {
                warn.push(`_redirects:${r.line} 状态码非 30x：${r.status}`);
            }
            // 站内绝对路径目标才校验存在性；外部 URL 与带通配的动态目标跳过
            if (!r.to.startsWith('/') || r.to.includes(':splat') || r.to.includes(':')) continue;
            const last = r.to.split('/').pop() ?? '';
            // 带扩展名的是文件（图片等），不能当目录补尾斜杠去找 index.html
            const target = last.includes('.') ? r.to : r.to.endsWith('/') ? r.to : `${r.to}/`;
            const covered = existsSync(join(DIST, target)) || sources.has(target) || sources.has(r.to);
            if (!covered) fail.push(`_redirects:${r.line} 目标在本项目里不存在：${r.from} → ${r.to}`);
        }
    }

    /*
     * ── 6. 技术栈不外露 ──────────────────────────────────
     * 为什么做成闸而不是写进文档：这类泄露是「每加一句文案都可能复发」的，靠人记住必然
     * 失效。2026-10-30 一次性清了 20 多处，其中 4 处（Dashboard 的流水线步骤、媒体库的
     * 删除确认框）是拿构建产物扫出来才发现的 —— 源码 grep 被结果条数上限截断漏掉了它们。
     *
     * 判据故意用精确短语，不用 Astro / Supabase 这类裸词：依赖自带的字符串撞不得，
     * supabase-js 里就有 "Cloudflare Workers detected"、"contacting the Supabase Auth server"
     * 和几条 github.com 文档链接，它们不在界面显示，也不在本次要求范围内（站主选择只清界面）。
     * 同理不校验 data-astro-cid-* 与 /_astro/ —— 删前者会让作用域样式全部失配、全站样式崩。
     */
    const STACK_WORDS = [
        'Astro · Supabase', 'Astro 静态站', 'Supabase 内容库', 'Supabase Auth ·', '密码由 Supabase',
        '静态站前台', '快照写入仓库', '快照进仓库', '代码仓库', '受 git 管理', '仓库静态',
        'verify:site', 'Pages Function', 'Pages 重建', 'Pages 上线', 'Cloudflare Pages',
        'R2 上传', 'R2 图片', 'R2 对象', 'R2 绑定', 'GH_API_TOKEN', 'GH_OWNER', 'content/*.yaml', '发布闸',
    ];
    /*
     * ── 6b. 对外联系邮箱只有一个 ─────────────────────────────
     * 2026-12 站点决策：全站统一 sales@cenneticcnc.com。旧地址 bella@cennetic.com
     * 曾散在 226 处文章正文/FAQ、17 处手工维护的 locked 页、2 处 service.astro ——
     * 只改库拦不住复发：正文是从后台粘进来的，再粘一份旧素材就回来了。
     * 不区分大小写：库里实测出现过 Bella@cennetic.com 这种首字母大写变体。
     */
    const RETIRED_EMAILS: Array<[RegExp, string]> = [
        [/bella@cennetic\.com/gi, 'sales@cenneticcnc.com'],
    ];
    async function* walkAssets(dir: string): AsyncGenerator<string> {
        for (const name of await readdir(dir)) {
            const p = join(dir, name);
            if ((await stat(p)).isDirectory()) yield* walkAssets(p);
            /* 只扫会被人看到的东西：页面与脚本；sourcemap 不算产物文案，跳过 */
            else if (/\.(js|html)$/i.test(name) && !/\.map$/i.test(name)) yield p;
        }
    }
    let stackScanned = 0;
    for await (const f of walkAssets(DIST)) {
        const rel = f.slice(DIST.length + 1).replace(/\\/g, '/');
        const text = await readFile(f, 'utf8');
        stackScanned++;
        for (const w of STACK_WORDS) {
            const n = text.split(w).length - 1;
            if (n > 0) fail.push(`${rel} 出现不该外露的技术栈字样「${w}」×${n}`);
        }
        for (const [re, want] of RETIRED_EMAILS) {
            const n = (text.match(re) ?? []).length;
            if (n > 0) fail.push(`${rel} 出现已停用的联系邮箱 ×${n}（全站应统一为 ${want}）`);
        }
    }
    if (!existsSync(join(DIST, 'admin'))) warn.push('dist/admin 不存在：本次未校验后台产物的技术栈字样（先跑 npm run build）');

    // ── 汇总 ────────────────────────────────────────────────────
    console.log(`产物页面 ${pages.length} 个（可索引 ${indexable.size}）｜sitemap ${listed.size} 条｜_redirects 规则已解析｜技术栈扫描 ${stackScanned} 个文件`);
    if (warn.length > 0) {
        console.log(`\n提示 ${warn.length} 条（不阻塞）：`);
        for (const w of warn.slice(0, 20)) console.log(`  · ${w}`);
        if (warn.length > 20) console.log(`  … 其余 ${warn.length - 20} 条`);
    }

    if (fail.length > 0) {
        console.error(`\n✗ 自洽校验未通过，共 ${fail.length} 项：`);
        for (const f of fail.slice(0, 40)) console.error(`  · ${f}`);
        if (fail.length > 40) console.error(`  … 其余 ${fail.length - 40} 项`);
        process.exitCode = 1;
    } else {
        console.log('\n✓ 通过：title/H1/canonical 合规，sitemap 与产物双向一致，noindex 未泄漏，_redirects 无跨域名写法且目标可达。');
    }
}

main().catch((e) => {
    console.error('校验脚本异常：', e);
    process.exitCode = 1;
});
