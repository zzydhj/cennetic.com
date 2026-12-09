/**
 * 正文编辑器：纯文本模式（空行分段、系统自动包 <p>）与源码模式（完整 HTML）二选一，
 * 外加固定高度的渲染预览——编辑区与预览区同高，切换不跳版。
 * 存量迁移正文含表格/样式等复杂结构：这类内容锁定纯文本模式，避免段落化破坏结构。
 * 保存时仍由页面统一走 sanitizeHtml，这里的预览也先过一遍，避免「所见非所得」。
 *
 * 工具条上的插图/插视频/插链接都是「生成一行正确标签」而不是手写 HTML：
 * 运营不需要认得标签，只需要粘链接、挑图、选中文字。
 */
import { useEffect, useMemo, useRef, useState, type ClipboardEvent as ReactClipboardEvent } from 'react';
import { uploadImage } from '../lib/media';
import { useUploadScope } from '../lib/uploadScope';
import { useToast } from './Toast';
import { sanitizeHtml } from '../lib/sanitize';
import { countYtMarkers, renderYtPreview, withoutYtMarkers, ytMarker } from '../lib/ytEmbed';
import { stripHtml } from '../lib/format';
import { cx } from '../lib/cx';
import { Icon } from './Icon';
import { Button, Switch, Textarea } from './ui';
import { MediaPicker } from './MediaPicker';

/** 编辑区与预览区共用的固定高度：切换预览、切换模式都不跳版；compact 给简介这类短字段 */
const PANE_H = 'h-[26rem]';
const PANE_H_SM = 'h-40';

/** 只允许 p / br / img（插图插入的）/ style（整段 CSS）算「简单内容」；出现其它标签（表格/标题等）即复杂结构 */
const COMPLEX_TAG = /<(?!\/?(p|br|img|style)\b)[^>]*>/i;

/** 含表格等复杂结构判据前先把视频标记摘掉：它是工具条自己插的一行，不该把内容踢出纯文本模式 */
const isComplex = (html: string): boolean => COMPLEX_TAG.test(withoutYtMarkers(html));

/**
 * 把「到底是什么把内容判成复杂结构」列出来。
 * 上一版这里只靠按钮置灰 + 悬停提示，运营看到的是一个点不动的灰色按钮，
 * 只会当成坏了 —— 禁用态必须自己把理由说出来。
 */
function complexTags(html: string): string[] {
    const names = new Set<string>();
    for (const m of withoutYtMarkers(html).matchAll(/<\/?([a-z][a-z0-9]*)/gi)) {
        const n = m[1]!.toLowerCase();
        if (!/^(p|br|img|style)$/.test(n)) names.add(n);
    }
    return [...names].sort();
}

/** 纯文本 → HTML：空行分段包 <p>，段内换行变 <br>；以 < 开头的块与整段 <style> 原样保留 */
function textToHtml(plain: string): string {
    /* 先摘出整段 CSS：里面有空行也不能被切成段落 */
    const styles: string[] = [];
    const stripped = plain.replace(/<style[\s\S]*?<\/style>/gi, (m) => {
        styles.push(m);
        return `\u0000STYLE${styles.length - 1}\u0000`;
    });
    const html = stripped
        .split(/\n{2,}/)
        .filter((b) => b.trim() !== '')
        .map((b) => (b.trimStart().startsWith('<') ? b : `<p>${b.replace(/\n/g, '<br>')}</p>`))
        .join('\n');
    return html.replace(/(?:<p>)?\u0000STYLE(\d+)\u0000(?:<\/p>)?/g, (_, i: string) => styles[Number(i)] ?? '');
}

/** HTML → 纯文本：只拆 p/br，其余标签原样留着（复杂内容本就不该进纯文本模式） */
function htmlToText(html: string): string {
    return html
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p\s*>/gi, '\n\n')
        .replace(/<p(\s[^>]*)?>/gi, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

export function HtmlField({
    value,
    onChange,
    sample,
    help,
    compact,
}: {
    value: unknown;
    onChange: (v: string) => void;
    /** 可选的 HTML 示例模板（产品详情用） */
    sample?: string;
    /** 字段说明，展示在工具条下方一行，不再靠悬停气泡 */
    help?: string;
    /** 矮版编辑区：简介这类一两句的字段不用占一整屏 */
    compact?: boolean;
}): JSX.Element {
    const text = String(value ?? '');
    const ref = useRef<HTMLTextAreaElement>(null);
    const toast = useToast();
    /* 上传时要告诉服务端这张图属于哪篇内容，才能生成带归属的文件名 */
    const scope = useUploadScope();
    const [pasting, setPasting] = useState(0);
    const [preview, setPreview] = useState(false);
    const [pick, setPick] = useState(false);
    const [showSample, setShowSample] = useState(false);
    /* 纯文本模式自己的草稿：显示不走 value 反推，避免输入过程中的往返抖动 */
    const [plain, setPlain] = useState(() => htmlToText(text));
    const [mode, setMode] = useState<'plain' | 'html'>(() => (isComplex(text) ? 'html' : 'plain'));

    /* 外部改动（载入、放弃改动、插模板）同步进来：复杂内容强制回源码模式，简单内容刷新纯文本草稿 */
    useEffect(() => {
        if (isComplex(text)) {
            if (mode === 'plain') setMode('html');
            return;
        }
        if (mode === 'plain' && textToHtml(plain) !== text) setPlain(htmlToText(text));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [text]);

    const canPlain = !isComplex(text);
    /* 禁用理由：当前正文里那些不允许被段落化的标签 */
    const blockers = useMemo(() => (canPlain ? [] : complexTags(text)), [text, canPlain]);
    const paneH = compact ? PANE_H_SM : PANE_H;

    const stat = useMemo(() => {
        const p = stripHtml(text);
        return {
            words: p ? p.split(/\s+/).length : 0,
            chars: p.length,
            imgs: (text.match(/<img\b/gi) ?? []).length,
            links: (text.match(/<a\b[^>]+href=["'](?!https?:\/\/)[^"']*["']/gi) ?? []).length,
            tables: (text.match(/<table\b/gi) ?? []).length,
            vids: countYtMarkers(text),
        };
    }, [text]);

    /**
     * 在当前选区上改写：有选区就替换掉（插链接要靠它把选中文字变成锚文本），
     * 没选区就是在光标处插入。两种模式的文本源不同，插入后各自回写。
     * 预览开着时编辑区未挂载（ref 为空），只能追加到末尾。
     */
    function splice(snippet: string): void {
        const el = ref.current;
        if (!el) {
            if (mode === 'plain') {
                const next = plain ? `${plain.replace(/\n+$/, '')}\n\n${snippet}` : snippet;
                setPlain(next);
                onChange(textToHtml(next));
            } else {
                onChange(text + snippet);
            }
            return;
        }
        const src = mode === 'plain' ? plain : text;
        const s = el.selectionStart;
        const e = el.selectionEnd;
        const next = src.slice(0, s) + snippet + src.slice(e);
        if (mode === 'plain') {
            setPlain(next);
            onChange(textToHtml(next));
        } else {
            onChange(next);
        }
        const caret = s + snippet.length;
        requestAnimationFrame(() => {
            el.focus();
            el.selectionStart = el.selectionEnd = caret;
        });
    }

    /** 源码模式在光标处插入；纯文本模式追加成独立一段（插的是标签，不是文字） */
    function insert(snippet: string): void {
        /* 块级标签在纯文本里必须独占一段：贴着上一行写会被并进 <p> 里 */
        splice(/<(div|figure|table|ul|ol|p|h[1-6])\b/i.test(snippet) ? `\n\n${snippet}\n\n` : snippet);
    }

    /*
     * 插视频：只问链接，不要求运营写任何标签。
     * 存进正文的是一行占位标记（原因见 lib/ytEmbed），发布后由前台换成播放器。
     */
    function insertVideo(): void {
        const link = prompt('粘贴 YouTube 视频链接（或 11 位视频 ID）：', '');
        if (!link || !link.trim()) return;
        const title = prompt('给视频写一句说明（显示在播放器下方，可留空）：', '') ?? '';
        insert(ytMarker(link, title));
        toast.ok('视频已插入', '正文里会留下一行占位标记，预览和发布后都是播放器');
    }

    /** 插链接：选中了文字就把选中内容变成锚文本，没选就给你一段可直接改的占位 */
    function insertLink(): void {
        const url = prompt('链接地址（站内页面用 /xxx/ 开头，外部网站填完整网址）：', '');
        const link = url?.trim().replace(/"/g, '') ?? '';
        if (!link) return;
        /* 伪协议存进去会被保存时的 sanitize 剔掉链接（变成普通文字），这里当场说清 */
        if (/^(javascript|data|vbscript):/i.test(link)) {
            toast.fail('这个地址不能用', '只支持 http/https 网址或以 / 开头的站内页面');
            return;
        }
        const el = ref.current;
        const src = mode === 'plain' ? plain : text;
        const sel = el ? src.slice(el.selectionStart, el.selectionEnd) : '';
        const label = sel.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
        splice(`<a href="${link}">${label || '链接文字'}</a>`);
    }

    /*
     * 粘贴本地图片（包括从微信/QQ/浏览器复制的截图）：直接传图并插在光标处。
     * 以前必须先切到媒体库页上传、再回编辑页用「插图」挑回来，写到一半跳走很容易丢内容。
     * 挂在容器上而不是 textarea：自定义 Textarea 不一定会转发 onPaste，而事件会冒泡到这一层。
     */
    async function onPaste(e: ReactClipboardEvent<HTMLDivElement>): Promise<void> {
        const files = Array.from(e.clipboardData?.files ?? []).filter((f) => f.type.startsWith('image/'));
        if (!files.length) return;   // 粘的是文字，不拦，走浏览器默认行为
        e.preventDefault();
        setPasting((n) => n + files.length);
        for (const f of files) {
            try {
                const up = await uploadImage(f, scope);
                const stem = f.name.replace(/\.[^.]+$/, '').trim();
                /* 截图类文件名（image1、截图、blob…）当 alt 没有意义，宁可不填也要提醒补，
                   否则正文里会攒出一堆无效 alt —— 这次刚把产品图的空 alt 清理过 */
                const generic = !stem || /^(image|blob|screenshot|screen[\s-]*shot|pasted|截图|屏幕快照|图片)\d*$/i.test(stem);
                insert(
                    `<img src="${up.url}" alt="${generic ? '' : stem.replace(/"/g, '')}"${up.width ? ` width="${up.width}"` : ''}${up.height ? ` height="${up.height}"` : ''} loading="lazy">`,
                );
                if (generic) toast.ok('图片已插入', '文件名看不出内容，alt 先留空了，请补一句描述');
            } catch (err) {
                toast.fail('粘贴的图片没传上去', err instanceof Error ? err.message : '未知错误');
            } finally {
                setPasting((n) => Math.max(0, n - 1));
            }
        }
    }

    const toPlain = (): void => {
        if (!canPlain) return;
        setPlain(htmlToText(text));
        setMode('plain');
    };
    const toHtml = (): void => {
        onChange(textToHtml(plain));
        setMode('html');
    };

    return (
        <div
            onPaste={onPaste}
            className="overflow-hidden rounded-lg border border-slate-200/90 bg-white shadow-inner transition-shadow focus-within:shadow-card focus-within:border-brand-300"
        >
            {/* 工具条 */}
            <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-100 bg-[linear-gradient(180deg,#fcfdff,#f5f7fb)] px-2 py-1.5">
                <span className="mr-0.5 flex items-center gap-0.5 rounded-md bg-slate-200/70 p-0.5">
                    <button
                        type="button"
                        onClick={toPlain}
                        disabled={!canPlain}
                        title={canPlain
                            ? '像写字一样输入：空行分段，系统自动包段落标签；整段 <style> CSS 也会原样保留'
                            : `正文里有 ${blockers.slice(0, 6).join('、')} 这类结构标签，切纯文本会把它们压平，所以只能源码模式编辑`}
                        className={cx(
                            'rounded px-2 py-1 text-[11px] font-medium transition-colors',
                            mode === 'plain' ? 'bg-white text-brand-700 shadow-sm' : 'text-slate-500 hover:text-slate-700',
                            !canPlain && 'cursor-not-allowed opacity-40 hover:text-slate-500',
                        )}
                    >
                        纯文本
                    </button>
                    <button
                        type="button"
                        onClick={toHtml}
                        title="直接编辑 HTML 源码（表格、样式、图集这类复杂内容用这个）"
                        className={cx(
                            'rounded px-2 py-1 text-[11px] font-medium transition-colors',
                            mode === 'html' ? 'bg-white text-brand-700 shadow-sm' : 'text-slate-500 hover:text-slate-700',
                        )}
                    >
                        源码
                    </button>
                </span>
                <Button size="sm" variant="secondary" icon="image" onClick={() => setPick(true)}>
                    插图
                </Button>
                <Button size="sm" variant="secondary" icon="play" onClick={insertVideo} title="粘贴 YouTube 链接即可，不需要写任何代码">
                    插视频
                </Button>
                <Button size="sm" variant="secondary" icon="link" onClick={insertLink} title="先在正文里选中要变成链接的文字，再点这里">
                    插链接
                </Button>
                {pasting > 0 && (
                    <span className="flex items-center gap-1 rounded bg-brand-50 px-2 py-1 text-[11px] font-medium text-brand-700">
                        <Icon name="image" className="h-3.5 w-3.5" />
                        图片上传中 ×{pasting}
                    </span>
                )}
                {sample && (
                    <Button size="sm" variant="secondary" icon="layers" onClick={() => setShowSample((s) => !s)}>
                        示例模板
                    </Button>
                )}
                <span className="ml-auto flex items-center gap-2">
                    <span className="hidden items-center gap-2 text-[10px] tabular-nums text-slate-400 sm:flex">
                        <span title="正文纯文本字数">{stat.words} 词</span>
                        <span className="h-2.5 w-px bg-slate-200" />
                        <span title="图片数">{stat.imgs} 图</span>
                        <span className="h-2.5 w-px bg-slate-200" />
                        <span title="内部链接数">{stat.links} 内链</span>
                        {stat.vids > 0 && (
                            <>
                                <span className="h-2.5 w-px bg-slate-200" />
                                <span title="YouTube 视频数">{stat.vids} 视频</span>
                            </>
                        )}
                        {stat.tables > 0 && (
                            <>
                                <span className="h-2.5 w-px bg-slate-200" />
                                <span title="表格数">{stat.tables} 表</span>
                            </>
                        )}
                    </span>
                    <span className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
                        预览
                        <Switch checked={preview} onChange={setPreview} label="渲染预览" />
                    </span>
                </span>
            </div>

            {help && <p className="border-b border-slate-100 bg-white px-3 py-1.5 text-[11px] leading-relaxed text-slate-400">{help}</p>}

            {/* 禁用态自己把理由说出来：只靠置灰 + 悬停，运营只会以为按钮坏了 */}
            {!canPlain && (
                <p className="border-b border-slate-100 bg-slate-50/80 px-3 py-1.5 text-[11px] leading-relaxed text-slate-500">
                    「纯文本」点不动不是坏了：这篇正文里有
                    <span className="mx-1 font-mono text-[10.5px] text-slate-600">{blockers.slice(0, 8).join('、')}</span>
                    这类结构标签，切成纯文本会把表格、标题压平，内容会丢。
                    要加东西不需要切模式 —— 把光标放到要插的位置，点上方
                    <span className="mx-1 font-medium text-slate-600">插图 / 插视频 / 插链接</span>
                    就行。
                </p>
            )}

            {showSample && sample && (
                <div className="border-b border-slate-100 bg-gold-soft/70 p-3 animate-fade-up">
                    <div className="mb-2 flex items-center gap-2">
                        <Icon name="sparkle" className="h-3.5 w-3.5 text-gold-600" />
                        <span className="text-[11px] font-semibold text-gold-700">不知道怎么写就照这个改</span>
                        <Button
                            size="sm"
                            variant="gold"
                            className="ml-auto"
                            onClick={() => {
                                if (text.trim() && !confirm('上方已有内容，插入模板会覆盖，继续？')) return;
                                onChange(sample);
                                if (isComplex(sample)) setMode('html');
                                setShowSample(false);
                            }}
                        >
                            插入模板
                        </Button>
                        <Button size="sm" variant="ghost" icon="close" onClick={() => setShowSample(false)}>
                            收起
                        </Button>
                    </div>
                    <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded-lg bg-white/80 p-2.5 font-mono text-[11px] leading-relaxed text-slate-600 ring-1 ring-inset ring-gold-300/40">
                        {sample}
                    </pre>
                </div>
            )}

            {preview ? (
                <div
                    className={cx('html-preview overflow-y-auto bg-white px-4 py-3.5', paneH)}
                    dangerouslySetInnerHTML={{ __html: renderYtPreview(sanitizeHtml(text)) }}
                />
            ) : mode === 'plain' ? (
                <Textarea
                    ref={ref}
                    value={plain}
                    onChange={(e) => {
                        setPlain(e.target.value);
                        onChange(textToHtml(e.target.value));
                    }}
                    placeholder="直接写字：空一行就是新段落，系统自动包段落标签。图、视频、链接都用上方按钮插，不用自己写标签。"
                    className={cx('resize-none rounded-none border-0 bg-white shadow-none focus:shadow-none', paneH)}
                />
            ) : (
                <Textarea
                    ref={ref}
                    mono
                    value={text}
                    onChange={(e) => onChange(e.target.value)}
                    className={cx('resize-none rounded-none border-0 bg-white shadow-none focus:shadow-none', paneH)}
                    spellCheck={false}
                />
            )}

            <MediaPicker open={pick} onClose={() => setPick(false)} onPick={(m) => insert(
                `<img src="${m.src}" alt="${m.alt}"${m.width ? ` width="${m.width}"` : ''}${m.height ? ` height="${m.height}"` : ''} loading="lazy">`,
            )} />
        </div>
    );
}
