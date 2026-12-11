import { useEffect, useRef, useState } from 'react';
import { triggerPublish, fetchPublishStatus, type PublishStatus } from '../lib/publish';
import { precheckPublish } from '../lib/precheck';
import { fetchLatestChange, invalidateReadouts } from '../lib/readouts';
import { ago } from '../lib/format';
import { cx } from '../lib/cx';
import { Icon } from './Icon';
import { Button, Spinner } from './ui';
import { ConfirmDialog } from './Overlay';
import { useToast } from './Toast';

/** 本机记录「上一次由这个浏览器触发的发布」时间，用来点亮「改动待发布」 */
const LS_KEY = 'cennetic:lastPublish';
/** 轮询节奏与上限：流水线本身要 2–6 分钟，再留足站点重建的余量 */
const POLL_MS = 20000;
const POLL_MAX_MS = 15 * 60 * 1000;

const STATE_TEXT: Record<PublishStatus['state'], string> = {
    queued: '发布排队中',
    running: '正在检查与构建',
    succeeded: '已上线',
    failed: '未上线',
    unknown: '发布状态待确认',
};

/**
 * 顶栏「发布上线」：把内容库里的改动推到线上。
 * 链路：本按钮 → /api/publish（服务端函数）→ 构建流水线（快照 + 回归闸 + 提交）→ 线上重建。
 * 反馈一律走 Toast + 内联进度，不再用 window.confirm/alert。
 *
 * 不展示 runUrl：接口会返回流水线运行页地址（那是排障入口），但它是代码托管站的
 * 仓库链接，直接挂在后台 UI 上等于把仓库地址交给任何能看到屏幕的人（2026-10-30 按站主要求去掉）。
 * 要看进度请走服务端日志或让运维直接给链接。
 */
export function PublishButton({ drafts = 0 }: { drafts?: number }): JSX.Element {
    const toast = useToast();
    const [ask, setAsk] = useState(false);
    const [busy, setBusy] = useState(false);
    const [lastAt, setLastAt] = useState<string | null>(null);
    const [latest, setLatest] = useState<string | null>(null);
    /** 本次发布的结果；null = 这台浏览器还没触发过发布（或已清掉） */
    const [pub, setPub] = useState<PublishStatus | null>(null);
    const [since, setSince] = useState<string | null>(null);
    /** 只对终态弹一次 toast，避免轮询重复轰炸 */
    const notified = useRef<string>('');

    useEffect(() => {
        const saved = window.localStorage.getItem(LS_KEY);
        setLastAt(saved);
        setSince(saved);
        void fetchLatestChange().then(setLatest);
    }, []);

    /*
     * 跟着 since 轮询发布结果。不这么做的话，「触发成功」会被运营当成「发布成功」：
     * 流水线后面那三步（快照 / 回归闸 / 提交）任何一处红掉，前台都纹丝不动。
     */
    useEffect(() => {
        if (!since) return;
        const startedAt = Date.now();
        let dead = false;
        const tick = async (): Promise<void> => {
            const s = await fetchPublishStatus(since);
            if (dead) return;
            setPub(s);
            if ((s.state === 'succeeded' || s.state === 'failed') && notified.current !== `${since}:${s.state}`) {
                notified.current = `${since}:${s.state}`;
                toast.push({
                    tone: s.state === 'succeeded' ? 'success' : 'error',
                    title: s.state === 'succeeded' ? '发布完成，内容已上线' : `发布未完成：${s.step ?? '构建流水线'}`,
                    desc: s.hint ?? '',
                    duration: s.state === 'succeeded' ? 8000 : 24000,
                });
            }
        };
        void tick();
        const id = window.setInterval(() => {
            if (Date.now() - startedAt > POLL_MAX_MS) {
                window.clearInterval(id);
                if (!dead) setPub((p) => (p && (p.state === 'succeeded' || p.state === 'failed') ? p : { state: 'unknown', hint: '超过 15 分钟还没等到结果，请刷新后台或联系运维。' }));
                return;
            }
            void tick();
        }, POLL_MS);
        return () => {
            dead = true;
            window.clearInterval(id);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [since]);

    const dirty = !!latest && (!lastAt || latest > lastAt);

    /*
     * 胶囊优先说「这次发布的结果」，结果未知时才退回原来的「改动待发布 / 已同步」。
     * 未上线不自动清掉：它是个待处理的故障，只能由人手动收起或下一次发布覆盖。
     */
    const shown = pub && pub.state !== 'succeeded' ? pub : null;
    const pillText = busy
        ? '正在发布'
        : shown
            ? `${STATE_TEXT[shown.state]}${shown.state === 'failed' && shown.step ? ` · ${shown.step}` : ''}`
            : dirty
                ? `内容改动待发布${drafts > 0 ? ` · ${drafts} 篇草稿` : ''}`
                : '内容与线上一致';
    const pillTip = busy
        ? '正在把改动交给发布流水线'
        : shown
            ? `${shown.hint ?? ''}${shown.runNumber ? `（第 ${shown.runNumber} 次运行）` : ''}`
            : dirty
                ? `最后一次改动：${ago(latest)}`
                : lastAt
                    ? `上次发布触发于 ${ago(lastAt)}`
                    : '内容与线上一致';

    async function go(): Promise<void> {
        setAsk(false);
        setBusy(true);

        /*
         * 发布是全站级的：快照逐行检查内容，一行不合格就整次中断，
         * 而“触发”本身会回成功——不先预检，运营只会看到「发布已触发」然后什么也没发生。
         */
        const bad = await precheckPublish();
        if (bad.length > 0) {
            setBusy(false);
            toast.push({
                tone: 'error',
                title: `有 ${bad.length} 处内容不合格，已拦下本次发布`,
                desc: bad.slice(0, 3).join('；') + (bad.length > 3 ? `；另有 ${bad.length - 3} 处，改完再发` : ''),
                duration: 16000,
            });
            return;
        }

        const r = await triggerPublish('admin');
        setBusy(false);
        if (r.ok) {
            const stamp = new Date().toISOString();
            window.localStorage.setItem(LS_KEY, stamp);
            setLastAt(stamp);
            invalidateReadouts();
            void fetchLatestChange().then(setLatest);
            /* 开新一轮跟踪：轮询 effect 会接手把真实结果说出来 */
            setPub({ state: 'queued', hint: '已排进发布队列，正在等待构建。' });
            setSince(stamp);
            toast.push({
                tone: 'success',
                title: '发布已触发',
                desc: '正在自动检查与构建，约 2–6 分钟后顶栏会告诉你结果',
                duration: 8000,
            });
        } else {
            toast.push({ tone: 'error', title: '发布触发失败', desc: r.error ?? '未知错误' });
        }
    }

    return (
        <div className="flex items-center gap-2.5">
            {/* 状态胶囊：未发布改动 / 已同步，两种语气 */}
            <span
                className={cx(
                    'hidden items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ring-1 ring-inset lg:inline-flex',
                    busy || shown?.state === 'queued' || shown?.state === 'running'
                        ? 'bg-brand-50 text-brand-700 ring-brand-100'
                        : shown?.state === 'failed'
                            ? 'bg-accent-soft text-accent ring-accent/15'
                            : shown?.state === 'unknown'
                                ? 'bg-amber-50 text-amber-700 ring-amber-100'
                                : dirty
                                    ? 'bg-amber-50 text-amber-700 ring-amber-100'
                                    : 'bg-emerald-50 text-emerald-700 ring-emerald-100',
                )}
                title={pillTip}
            >
                <span className="relative flex h-1.5 w-1.5">
                    {(busy || dirty || shown?.state === 'running' || shown?.state === 'queued') && (
                        <span className="absolute inline-flex h-full w-full rounded-full bg-current opacity-60 animate-ping-soft" />
                    )}
                    <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-current" />
                </span>
                {pillText.length > 30 ? `${pillText.slice(0, 29)}…` : pillText}
                {shown?.state === 'failed' && (
                    <button
                        type="button"
                        onClick={() => {
                            setPub(null);
                            setSince(null);
                        }}
                        className="ml-0.5 rounded px-1 text-[10px] opacity-70 hover:opacity-100"
                        title="我已知道，收起这个提示"
                      >
                        ×
                    </button>
                )}
            </span>

            <Button
                variant="primary"
                icon={busy ? undefined : 'rocket'}
                loading={busy}
                onClick={() => setAsk(true)}
                disabled={busy}
                title="后台改动只有发布后才会出现在前台"
                className={cx('shine', dirty && !busy && 'ring-2 ring-gold-300/70')}
            >
                {busy ? '发布中' : '发布上线'}
            </Button>

            <ConfirmDialog
                open={ask}
                onClose={() => setAsk(false)}
                onConfirm={() => void go()}
                title="确认发布上线？"
                desc="会把你在后台的改动更新到网站：先自动检查，再重建网站，全程约 2–6 分钟。顶栏会实时告诉你成没成。"
                confirmLabel="开始发布"
                tone="primary"
            >
                <div className="mt-3 flex items-center gap-1.5 rounded-lg bg-slate-50 px-3 py-2.5 text-[11px] font-medium text-slate-600 ring-1 ring-inset ring-slate-100">
                    <span className="inline-flex items-center gap-1">
                        <Icon name="database" className="h-3.5 w-3.5 text-brand-500" />
                        收齐改动
                    </span>
                    <Icon name="chevronRight" className="h-3 w-3 text-slate-300" />
                    <span className="inline-flex items-center gap-1">
                        <Icon name="shield" className="h-3.5 w-3.5 text-brand-500" />
                        自动检查
                    </span>
                    <Icon name="chevronRight" className="h-3 w-3 text-slate-300" />
                    <span className="inline-flex items-center gap-1">
                        <Icon name="globe" className="h-3.5 w-3.5 text-brand-500" />
                        更新到网站
                    </span>
                </div>
                {drafts > 0 && (
                    <p className="mt-2.5 text-[11px] leading-relaxed text-amber-700">
                        当前有 {drafts} 篇草稿：它们会一并保存，但网站上只显示已发布的内容。
                    </p>
                )}
            </ConfirmDialog>
        </div>
    );
}

/** 供其它页面复用的「发布中」小指示 */
export function Publishing({ label = '正在发布' }: { label?: string }): JSX.Element {
    return (
        <span className="inline-flex items-center gap-2 rounded-full bg-brand-50 px-2.5 py-1 text-[11px] font-medium text-brand-700 ring-1 ring-inset ring-brand-100">
            <Spinner className="h-3 w-3" />
            {label}
        </span>
    );
}
