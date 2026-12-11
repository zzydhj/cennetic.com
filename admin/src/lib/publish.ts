import { supabase } from './supabase';

export interface PublishResult {
    ok: boolean;
    error?: string;
}

/**
 * 通知线上「内容变了，去跑快照发布」。
 * 真正干活的是服务端函数 /api/publish（它再触发构建流水线），
 * 这里只负责带上当前登录用户的令牌并给出可读结果。
 */
export async function triggerPublish(reason = 'admin'): Promise<PublishResult> {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (!token) return { ok: false, error: '登录状态已失效，请重新登录' };

    const res = await fetch('/api/publish', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ reason }),
    });

    let payload: { ok?: boolean; error?: string } = {};
    try {
        payload = (await res.json()) as typeof payload;
    } catch {
        /* 非 JSON 响应，按状态码兜底 */
    }

    if (res.ok && payload.ok) return { ok: true };
    return { ok: false, error: payload.error ?? `发布触发失败（HTTP ${res.status}）` };
}

/**
 * 发布结果（由 /api/publish-status 把构建流水线的真实结论翻译过来）：
 *  queued    还没看到运行记录
 *  running   正在自动检查 + 构建
 *  succeeded 已提交并上线
 *  failed    没上线，step/hint 说清卡在哪、该怎么办
 *  unknown   查不到（未配置、限流、网络异常），UI 得退回到「不阻断只提示」
 */
export interface PublishStatus {
    state: 'queued' | 'running' | 'succeeded' | 'failed' | 'unknown';
    step?: string;
    hint?: string;
    runNumber?: number;
    createdAt?: string;
    updatedAt?: string;
}

/** since：只看这个时间之后的运行，避免把上周的失败当成这次的结果 */
export async function fetchPublishStatus(since?: string): Promise<PublishStatus> {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (!token) return { state: 'unknown', hint: '登录状态已失效，重新登录后才能看到发布结果。' };

    try {
        const qs = since ? `?since=${encodeURIComponent(since)}` : '';
        const res = await fetch(`/api/publish-status${qs}`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) return { state: 'unknown', hint: '暂时查不到发布状态。' };
        return (await res.json()) as PublishStatus;
    } catch {
        return { state: 'unknown', hint: '网络异常，暂时查不到发布状态。' };
    }
}
