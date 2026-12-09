/**
 * 正文里的 YouTube 嵌入：存储格式是占位标记，渲染时才变成播放器。
 *
 * 为什么用标记而不是让运营直接写 <iframe>：
 *   1. 后台保存会过 sanitizeHtml，iframe 在 DROP_TAGS 黑名单里，粘进去会被静默删掉；
 *   2. 直接嵌 iframe 每篇都要拉 YouTube 约 500KB–1MB 的第三方 JS，LCP 与 TBT 会被拖垮，
 *      而且用户还没点播放就被 Google 种 cookie；
 *   3. 标记是 div + data-*，sanitize 不动它，能安全存进正文 HTML。
 *
 * 运营在后台只需要粘一条 YouTube 链接（或 11 位 ID），剩下的都在这里处理 ——
 * 包括从各种链接形态里把 ID 抠出来。ID 解析只写这一份：后台按钮把用户输入原样塞进
 * data-yt，不做任何加工，所以链接形态的容错也归这里，避免两处算法漂移。
 *
 * 幂等：替换后标记本身已不在（变成 figure），对同一串再跑一次不会重复包装。
 */

/** 从裸 ID、watch?v=、youtu.be/、/embed/、/shorts/ 以及带参数的形态里取出 11 位视频 ID */
export function youtubeId(raw: string): string | null {
    const s = raw.trim();
    if (!s) return null;
    /* 裸 ID：只由字母数字、-、_ 组成且长度 11 */
    if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
    const patterns = [
        /(?:v=|vi?=|\/embed\/|\/shorts\/|youtu\.be\/)([A-Za-z0-9_-]{11})/i,
    ];
    for (const re of patterns) {
        const m = s.match(re);
        if (m) return m[1];
    }
    return null;
}

/** 属性值里的引号与 & 必须转义：标记来自运营输入的标题，不能让它截断属性 */
function esc(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * 读属性前先还原实体：正文存回库时过了浏览器 DOMParser，标题里的 & 已经变成 &amp;，
 * 不还原再转义一次就成了 &amp;amp; —— 页面上就显示成“&amp;”。
 */
function unesc(s: string): string {
    return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

const PLAY_SVG =
    '<svg viewBox="0 0 48 32" width="48" height="32" fill="none" aria-hidden="true" focusable="false">' +
    '<path d="M47 15.5s0-7-1-10c-.5-2-2-3-4-3.5C38 1 24 1 24 1s-14 0-18 1c-2 .5-3.5 1.5-4 3.5-1 3-1 10-1 10s0 7 1 10c.5 2 2 3 4 3.5 4 1 18 1 18 1s14 0 18-1c2-.5 3.5-1.5 4-3.5 1-3 1-10 1-10Z" fill="#f00"></path>' +
    '<path d="m19 21 12-7-12-7v14Z" fill="#fff"></path></svg>';

/**
 * 模板侧（.astro）用的入口：把参数拼成标记再渲染，与后台存进来的正文走同一条路径。
 * 拼标记这件事也只写一份，避免组件与正文渲染出两种结构、CSS 得各写一套。
 */
export function youtubeEmbed(opts: { id: string; title?: string; poster?: string }): string {
    const marker =
        '<div class="yt-embed" data-yt="' + esc(opts.id) + '"' +
        (opts.title ? ` data-title="${esc(opts.title)}"` : '') +
        (opts.poster ? ` data-poster="${esc(opts.poster)}"` : '') +
        '></div>';
    return renderYoutubeEmbeds(marker);
}

/**
 * 把正文里的 <div class="yt-embed" data-yt="…" data-title="…"></div>
 * 换成「封面 + 播放按钮 + 无 JS 兜底链接」的门面结构。
 *
 * 封面默认用 i.ytimg.com 的 maxresdefault：1280×720 原生 16:9，阅读列拉到 700px 也不发虚。
 * 少数视频没有 maxres（会 404），BaseLayout 里一个错误监听退回 hqdefault ——
 * 代价是极少数情况多一个失败请求，比整段 iframe 轻两个数量级。
 * 已经有本地封面的（首页工厂视频）在标记上给 data-poster，就不去请求 ytimg。
 */
export function renderYoutubeEmbeds(html: string): string {
    if (!html || !html.includes('yt-embed')) return html;
    return html.replace(
        /<div\b[^>]*class="[^"]*\byt-embed\b[^"]*"[^>]*>\s*<\/div>/gi,
        (tag) => {
            const idAttr = unesc(tag.match(/data-yt="([^"]*)"/i)?.[1] ?? tag.match(/data-yt='([^']*)'/i)?.[1] ?? '');
            const titleAttr = unesc(tag.match(/data-title="([^"]*)"/i)?.[1] ?? '');
            const id = youtubeId(idAttr);
            /* 认不出 ID 时不输出播放器，但要给标记挂上 .yt-embed-broken：
               空 div 在页面上是隐形的，运营发布完根本不知道哪篇的链接写错了。
               样式见 src/styles/youtube-facade.css。 */
            if (!id) return tag.replace(/\bclass="([^"]*)"/i, 'class="$1 yt-embed-broken"');
            const title = titleAttr.trim() || `YouTube video ${id}`;
            const poster = unesc(tag.match(/data-poster="([^"]*)"/i)?.[1] ?? '').trim()
                || `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`;
            const watch = `https://www.youtube.com/watch?v=${id}`;
            return (
                '<figure class="yt-embed">' +
                /* 面向海外买家，可读文案一律英文：这里曾写「播放视频：」，
                   等于在 lang="en" 的页面上给屏幕阅读器塞中文 */
                `<button type="button" class="ytf" data-yt-id="${id}" aria-label="Play video: ${esc(title)}">` +
                `<img class="ytf-poster" src="${poster}" alt="${esc(title)}" width="1280" height="720" loading="lazy" decoding="async">` +
                `<span class="ytf-play" aria-hidden="true">${PLAY_SVG}</span>` +
                '</button>' +
                `<figcaption class="ytf-cap"><span class="ytf-title">${esc(title)}</span>` +
                `<a class="ytf-link" href="${watch}" target="_blank" rel="noopener noreferrer">Watch on YouTube</a>` +
                '</figcaption></figure>'
            );
        },
    );
}
