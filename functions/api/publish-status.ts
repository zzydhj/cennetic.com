/**
 * Pages Function：查「最近一次发布到底成没成」。
 *
 * 为什么需要：点「发布」只是按下 workflow_dispatch 的按钮，真正的内容落盘发生在
 * 构建流水线里（快照 → 回归闸 → 提交 main → 站点重建）。那几步任何一处失败，
 * 后台都只会显示「发布已触发」，运营看到的永远是成功，前台却什么都没变
 * （2026-12-11 真实发生：一篇正文粘进重复 H1 被回归闸拦下，连累同期另一篇
 * 修改一起没上线，而后台状态一直是「已发布」）。
 *
 * 本函数把流水线的真实结论翻译成运营能懂的一句话：在排队 / 正在构建 /
 * 已上线 / 没上线（卡在哪一步、该找谁）。
 *
 * 需要 Pages 环境变量（与 /api/publish 同一套）：
 *   GH_OWNER / GH_REPO / GH_WORKFLOW / GH_API_TOKEN
 * 权限只要 Actions 的读；发布用的 PAT 已具备。
 *
 * 与 /api/publish 一致：绝不把仓库地址、运行页 URL、第三方原始响应回给浏览器，
 * 那些字符串里含账号名与仓库名，屏幕被看到就等于泄露。
 */
import { json, requireUser, type FnCtx } from '../_lib/auth';

/** 流水线里的步骤名 → 运营看得懂的说法 + 下一步该做什么 */
const STEP_LABELS: Array<[RegExp, string, string]> = [
    [/checkout|setup-node|Set up job/i, '准备发布环境', '多半是平台抖动，稍后重新点一次「发布上线」；连续几次都这样请联系运维。'],
    [/安装依赖/i, '安装构建依赖', '稍后重试一次；连续失败请联系运维（可能是依赖锁文件与构建环境不一致）。'],
    [/变量注入|Secrets/i, '检查发布凭据', '发布凭据没配好或已失效，需要运维在构建平台的环境变量里核对。'],
    [/生成内容快照/i, '从内容库生成快照', '内容库里有一行数据不合格，快照生成中断。按提示改那条内容再发；后台「发布前自动检查」一般能提前发现。'],
    [/回归闸|verify/i, '整站自动检查（构建 + 自洽校验）', '内容已生成，但整站检查没过（例如某页出现两个主标题、标题缺锚点、链接被二次转义）。这一步要改代码或改内容，请联系运维并告诉我是哪一篇。'],
    [/提交并推送/i, '提交到线上', '检查和构建都过了，只是推送时撞上了另一次发布。等一两分钟重试即可。'],
];

const labelFor = (name: string): { step: string; hint: string } => {
    for (const [re, step, hint] of STEP_LABELS) if (re.test(name)) return { step, hint };
    return { step: name.slice(0, 40), hint: '请把这条截图发给运维，附上后台版本号。' };
};

interface GhRun {
    id: number;
    run_number: number;
    status: string;
    conclusion: string | null;
    created_at: string;
    updated_at: string;
    display_title?: string;
}

export const onRequestGet = async (ctx: FnCtx): Promise<Response> => {
    const denied = await requireUser(ctx);
    if (denied) return denied;

    const { GH_OWNER, GH_REPO, GH_WORKFLOW, GH_API_TOKEN } = ctx.env;
    if (!GH_OWNER || !GH_REPO || !GH_WORKFLOW || !GH_API_TOKEN) {
        console.error('publish-status not configured');
        return json({ state: 'unknown', hint: '发布状态查询尚未配置完成，请联系运维。' });
    }

    /* since：前端传「我这次点发布的时间」，只看那次之后的运行，避免把历史失败当成现在的结果 */
    const since = new URL(ctx.request.url).searchParams.get('since') ?? '';

    const gh = async (path: string): Promise<{ ok: boolean; status: number; json: unknown }> => {
        try {
            const r = await fetch(`https://api.github.com${path}`, {
                headers: {
                    Authorization: `Bearer ${GH_API_TOKEN}`,
                    'User-Agent': 'cennetic-admin-publish-status',
                    Accept: 'application/vnd.github+json',
                    'X-GitHub-Api-Version': '2022-11-28',
                },
            });
            const body = r.ok ? await r.json() : { message: await r.text() };
            return { ok: r.ok, status: r.status, json: body };
        } catch (e) {
            console.error('publish-status fetch threw', e instanceof Error ? e.message : String(e));
            return { ok: false, status: 0, json: {} };
        }
    };

    const list = await gh(
        `/repos/${GH_OWNER}/${GH_REPO}/actions/workflows/${encodeURIComponent(GH_WORKFLOW)}/runs?event=workflow_dispatch&per_page=5`,
    );
    if (!list.ok) {
        console.error('publish-status runs rejected', list.status);
        return json({ state: 'unknown', hint: '暂时查不到发布状态，稍后再看一眼。' }, 200);
    }
    const runs = ((list.json as { workflow_runs?: GhRun[] }).workflow_runs ?? []).filter(
        (x) => !since || x.created_at >= since,
    );
    if (!runs.length) {
        return json({ state: since ? 'queued' : 'unknown', hint: '还没看到这次发布的运行记录，稍等十几秒再刷新。' });
    }

    const run = runs[0];
    const base = { runNumber: run.run_number, createdAt: run.created_at, updatedAt: run.updated_at };

    if (run.status !== 'completed') {
        return json({ state: 'running', ...base, hint: '正在自动检查并构建网站，通常还要 2–6 分钟，可以先离开这一页。' });
    }
    if (run.conclusion === 'success') {
        return json({ state: 'succeeded', ...base, hint: '已上线。前台约 1–3 分钟内刷出新内容，若仍看到旧页请强制刷新一次。' });
    }
    if (run.conclusion === 'cancelled') {
        return json({ state: 'failed', ...base, step: '发布被中止', hint: '这次发布被取消了，内容没有上线。重新点一次「发布上线」即可。' });
    }

    /* 失败：再取一次 job 的步骤列表，找出红的那一步，翻成人话 */
    const jobs = await gh(`/repos/${GH_OWNER}/${GH_REPO}/actions/runs/${run.id}/jobs`);
    let bad: { step: string; hint: string } = { step: '发布流程', hint: '这次发布没有成功，内容未上线。请联系运维查看构建日志。' };
    if (jobs.ok) {
        for (const job of ((jobs.json as { jobs?: Array<{ steps?: Array<{ name: string; conclusion: string | null }> }> }).jobs ?? [])) {
            const failed = (job.steps ?? []).find((s) => s.conclusion === 'failure');
            if (failed) bad = labelFor(failed.name);
        }
    }
    return json({ state: 'failed', ...base, ...bad, hint: bad.hint });
};
