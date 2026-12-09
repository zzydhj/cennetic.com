/**
 * 正文里的 YouTube 占位标记：后台侧的读写。
 *
 * 存进正文的是一行 div，不是 <iframe>：
 *   1. 保存会过 sanitizeHtml，iframe 在 DROP_TAGS 黑名单里，粘进来会被静默删掉；
 *   2. 真嵌 iframe 每篇都要拉 YouTube 的第三方 JS，前台慢且还没播放就种 cookie；
 *   3. div + data-* 不在黑名单里，能安全存下来。
 * 前台由 src/lib/youtube-facade.ts 把它换成真正的播放器（那才是最终形态）。
 *
 * 这里刻意不与前台共用代码：后台是独立 SPA（构建根 admin/），跨 app import 要把
 * 两个包的构建配置绑在一起。而且职责不同 —— 这里只解决「让运营看得见自己插了什么」，
 * 不做 ID 容错解析（那是前台的事，只写一份）。万一两边结构对不上，前台会留下
 * 一个可见的 .yt-embed-broken 提示，不会静默出错。
 */

/** 标记形态：工具条插入的就是这一行，中间必须留空 */
const MARKER = /<div\b[^>]*\bclass="[^"]*\byt-embed\b[^"]*"[^>]*>\s*<\/div>/gi;

/** 属性值里的引号与 & 要转义：标题和链接都是运营手输的，不能让它截断属性 */
function esc(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * 生成标记。用户粘的原始内容（链接或 11 位 ID）一字不动地放进 data-yt ——
 * 后台不解析，所以不会出现「前台认得出、后台存成别的」的两种算法漂移。
 */
export function ytMarker(raw: string, title = ''): string {
    const t = title.trim();
    return `<div class="yt-embed" data-yt="${esc(raw.trim())}"${t ? ` data-title="${esc(t)}"` : ''}></div>`;
}

/** 判断是否复杂结构前先把标记摘掉：它是工具条自己插的，不该把内容踢出「纯文本」模式 */
export function withoutYtMarkers(html: string): string {
    return html.replace(MARKER, '');
}

/** 正文里有几个视频（工具条上的计数用） */
export function countYtMarkers(html: string): number {
    return (html.match(MARKER) ?? []).length;
}

/**
 * 预览用的替身卡片。
 *
 * 不做成真实封面图：运营在国内网络下取不到 i.ytimg.com，预览里一片裂图反而像我们的
 * bug；这里只需要回答「视频插在哪、插的是哪条」，播放效果发布后在前台看。
 */
export function renderYtPreview(html: string): string {
    if (!html.includes('yt-embed')) return html;
    return html.replace(MARKER, (tag) => {
        const link = decodeEntities(tag.match(/data-yt="([^"]*)"/i)?.[1] ?? '');
        const title = decodeEntities(tag.match(/data-title="([^"]*)"/i)?.[1] ?? '');
        return [
            '<div class="my-3">',
            // 16:9 的黑底 + 红色播放键：比例与前台一致，位置不会看错
            '<div class="flex aspect-video w-full items-center justify-center overflow-hidden rounded-lg bg-slate-900 ring-1 ring-inset ring-slate-700">',
            '<span class="flex h-9 w-14 items-center justify-center rounded-md bg-[#f00] text-[13px] text-white">▶</span>',
            '</div>',
            '<p class="mt-1 text-[11px] leading-relaxed text-slate-400">',
            'YouTube 视频已嵌入' + (title ? ` · ${esc(title)}` : ''),
            link ? `<span class="mt-0.5 block break-all select-all">${esc(link)}</span>` : '',
            '</p>',
            '</div>',
        ].join('');
    });
}

/** DOMParser 往返后 & 会变成 &amp;，显示前还原，别让运营看到一串实体 */
function decodeEntities(s: string): string {
    return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
