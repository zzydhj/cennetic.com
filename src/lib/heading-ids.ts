/**
 * 正文标题的锚点 id：缺就补，有就不动。
 *
 * 为什么需要这一层：目录（Toc）与「正文里每个标题都能被链接」都依赖 h2/h3 上的 id。
 * 迁移来的 113 篇是流水线批量补过 id 的（实测每篇 20–35 个全齐），而运营在后台
 * 新写的正文没人补 —— 实测新文章 7 个标题 0 个 id，于是：
 *   · 目录判定「少于 3 条不输出」→ 侧栏整块消失，阅读列塌成单轨贴左，右侧空 553px；
 *   · 别人无法用 #锚点 链接到某一节。
 *
 * 为什么在渲染期补而不是改库里的正文：
 *   1. 库里的正文保持「作者写的是什么就是什么」，后台再编辑再保存也不会漂；
 *   2. 历史文章（包括已经发布、当时没 id 的那些）不用重新发布就自动修好；
 *   3. 已有 id 一个都不动 —— 迁移期的 id 可能被外部文章或旧站链接引用，
 *      重新生成会让那些锚点全断。
 */
import { HEAD_RE, htmlToText } from './html-text.ts';

/**
 * 标题文字 → 锚点。
 * 与迁移期产出的形状保持一致（小写、非字母数字收成单个连字符、首尾不残留），
 * 所以「2. Measure the Delivery Route」得到 2-measure-the-delivery-route。
 */
export function slugHeading(text: string): string {
    return text
        .toLowerCase()
        /* 所有格的撇号直接去掉，别让它变成一个连字符（"Customer's Guide" → customers-guide） */
        .replace(/['’`]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        /* 长标题截断：id 是给人看的，也要保证 URL 不爆 */
        .slice(0, 60)
        .replace(/-+$/g, '');
}

/** 撞车就加序号；base 为空（纯中文/纯符号标题）时用 section 兜底，绝不能产出空 id */
function unique(base: string, used: Set<string>): string {
    const root = base || 'section';
    let id = root;
    let n = 2;
    while (used.has(id)) id = `${root}-${n++}`;
    used.add(id);
    return id;
}

/**
 * 给缺 id 的 h2/h3 补上锚点，其余内容逐字不动。
 * 幂等：补完再跑一遍不会变化，所以同一篇正文被多处调用也安全。
 */
export function ensureHeadingIds(html: string): string {
    if (!html) return html;

    /* 先收已有 id：新补的名字不能撞上它们，也不能彼此重复 */
    const used = new Set<string>();
    for (const m of html.matchAll(HEAD_RE)) {
        const id = (m[2]!.match(/\bid="([^"]*)"/i) ?? [])[1];
        if (id) used.add(id);
    }

    return html.replace(
        HEAD_RE,
        (all: string, level: string, attrs: string, inner: string) => {
            if (/\bid="/i.test(attrs)) return all;
            const id = unique(slugHeading(htmlToText(inner)), used);
            /* attrs 原样保留（可能带 class/style），只在末尾接上 id */
            return `<h${level}${attrs} id="${id}">${inner}</h${level}>`;
        },
    );
}
