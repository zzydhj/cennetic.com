/**
 * 正文自带 H1 的去重（渲染期）。
 *
 * 为什么需要：后台正文常是从 WordPress/发布模板整段粘来的 HTML，模板顶部自带一个
 * <h1>；而页头 PageHero 已经用「文章标题」输出了一个 H1 —— 同一页两个 H1 会被
 * 回归闸（scripts/verify/site.ts 第 1 条判据）判失败，于是「一篇粘错」就会卡住
 * 整条发布链路，而且后台仍显示「已发布」（2026-12-11 真实发生：
 * what-is-5-axis-machining 被拦，同期 compact-5-axis-cnc-buying-guide 的日期
 * 修改也跟着没上线）。
 *
 * 只删「文字与页头标题完全相同」的纯重复 —— 那种没有任何信息损失。文字不同就说明
 * 是两回事（正文想强调另一个标题），该由人决定留哪个，这里绝不静默丢内容，
 * 那种情况继续让闸门报错。
 */
import { htmlToText } from './html-text.ts';

/** 比文字不比标记：忽略大小写、实体、多余空白与首尾标点 */
function normalize(text: string): string {
    return htmlToText(text).toLowerCase().replace(/[.!?\s]+$/g, '').trim();
}

export function dropDuplicateH1(
    html: string | null | undefined,
    heading: string | null | undefined,
): string {
    const want = normalize(heading ?? '');
    if (!html || !want) return html ?? '';
    return html.replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, (all, inner: string) =>
        normalize(inner) === want ? '' : all,
    );
}
