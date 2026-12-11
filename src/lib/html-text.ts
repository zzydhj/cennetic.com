/**
 * HTML → 纯文本。
 *
 * 站里有三处要把正文/摘要里的 HTML 变成一句话（文章目录、产品页 meta description、
 * 产品分类页导语），以前各写一遍「抠标签 + 压空白」，但**漏了实体解码**：
 * 标题写着 <code>R&amp;D</code>，抠掉标签后剩下的还是 <code>R&amp;D</code> 这 5 个字符，
 * 模板里 <code>{text}</code> 会再转义一次 → 产出 <code>R&amp;amp;D</code> →
 * 页面上直接显示成「R&amp;D」。实测 60 个页面中招（全是目录项）。
 *
 * 约定：纯文本字段一律是解码后的字面文本，转义只交给渲染层做一次。
 * 这里的行为与浏览器的 <code>textContent</code> 对齐（只解一层，
 * 所以正文里刻意写出来的 <code>&amp;lt;</code> 仍会原样显示成 <code>&lt;</code>）。
 */

/** 正文里常见的命名实体；不认识的（含生僻别名）原样保留，不能把运营写的东西吃掉 */
const NAMED: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: '\u00a0',
    shy: '',
    ndash: '\u2013',
    mdash: '\u2014',
    lsquo: '\u2018',
    rsquo: '\u2019',
    ldquo: '\u201c',
    rdquo: '\u201d',
    hellip: '\u2026',
    deg: '°',
    plusmn: '±',
    times: '×',
    divide: '÷',
    micro: 'µ',
    sup2: '²',
    sup3: '³',
    middot: '·',
    laquo: '«',
    raquo: '»',
    trade: '™',
    reg: '®',
    copy: '©',
    euro: '€',
    pound: '£',
    sect: '§',
};

const ENT_RE = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,9}));/g;

const codePoint = (n: number): string | null =>
    n >= 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : null;

function decodeEntities(s: string): string {
    return s.replace(ENT_RE, (all, dec?: string, hex?: string, name?: string) => {
        if (dec !== undefined) return codePoint(Number(dec)) ?? all;
        if (hex !== undefined) return codePoint(parseInt(hex, 16)) ?? all;
        return NAMED[name!.toLowerCase()] ?? all;
    });
}

/**
 * 抠掉标签、还原实体、压平空白。
 * 传入空串或非字符串（库里的可空字段）时返回空串，调用方不必再判空。
 */
export function htmlToText(html: string | null | undefined): string {
    if (!html) return '';
    // 注释与条件注释里的文字不该进摘要，所以先整块删掉再抠标签
    return decodeEntities(
        html
            .replace(/<!--[\s\S]*?-->/g, ' ')
            .replace(/<[^>]*>/g, ' ')
    )
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * 剥掉正文里的 HTML 注释（渲染前调用）。
 *
 * 为什么在渲染期统一做，而不是要求运营粘完再手动删：后台正文常是从 WordPress
 * 发布模板整段粘进来的，模板自带一大段给编辑看的中文说明（「媒体占位」
 * 「YOUR_FEATURED_IMAGE_URL」「如果网站主题已经输出文章 H1，删除以下 h1 标签」）。
 * 这些字不会显示在页面上，却会原样进产物 —— 客户查看源码就能看到我们的内部流程
 * （实测一篇 19 段、5398 字符）。注释不是内容，剥掉还能让每页少 5KB。
 *
 * 顺便消除一个隐患：注释里写的示例标签（如 <!-- <h2>…</h2> -->）不会再被
 * 补锚点 / 抽目录 / FAQ 判定误当成真元素，所以这一步必须排在它们前面。
 * 只剥闭合完整的注释；未闭合的注释本身就是残缺 HTML，留给闸门/人去看，
 * 不在这里默默吞掉后半篇正文。
 */
export function stripHtmlComments(html: string | null | undefined): string {
    if (!html) return '';
    return html.replace(/<!--[\s\S]*?-->/g, '');
}

/**
 * 正文标题的形状：h2/h3 + 任意属性 + 非贪婪到同名闭合标签。
 * 抽目录（headingsFromHtml）与补锚点（heading-ids.ts）共用这一条 —— 两处必须
 * 看到完全相同的标题集合，否则目录项会指向正文里不存在的 id。
 * 带 g 标志：matchAll 与 replace 都不留下 lastIndex，可安全共享。
 */
export const HEAD_RE = /<h([23])\b([^>]*)>([\s\S]*?)<\/h\1>/gi;

/**
 * 从正文 HTML 里抽出目录项（避免在模板里做正则）。
 * 文本走 htmlToText：只抠标签不解实体，标题里的 &amp; 会被模板再转义一次，
 * 页面上就成了“&amp;”（实测 60 个页面的目录项中招）。
 */
export function headingsFromHtml(html: string): Array<{ id: string; text: string; level: 2 | 3 }> {
    const out: Array<{ id: string; text: string; level: 2 | 3 }> = [];
    for (const m of html.matchAll(HEAD_RE)) {
        /* 没有 id 的标题不能进目录：锚点跳不到任何地方 */
        const id = (m[2]!.match(/\bid="([^"]+)"/i) ?? [])[1];
        if (!id) continue;
        const text = htmlToText(m[3]);
        if (!text) continue;
        out.push({ id, text, level: Number(m[1]) as 2 | 3 });
    }
    return out;
}
