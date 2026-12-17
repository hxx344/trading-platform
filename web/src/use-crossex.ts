import { useEffect, useMemo, useRef, useState } from 'react';
import type { Control, Credentials, Job, Preview, Receipt, State, Venue } from '../../src/crossex/types.ts';
import { pricePlan } from '../../src/crossex/pricing.ts';
import { api, ApiError, writeTradeRequest } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { confirmedDomainTrade, scopedStopQuestion, submitDomainTrade, type ScopedTradeStop } from './domain-trade-requests.ts';
import { readAccessDenied } from './live-resource.ts';
import { useCoarseNow, useLiveResource } from './use-live-resource.ts';
import { DEFAULT_DRAFT, type Draft, ownershipError, STATE_PATH, summary, toPlan, VENUE } from './crossex-form.ts';
import type { CalloutTone } from './StateViews.tsx';

type Operation = 'setup' | 'leverage' | 'start' | 'control';
type Banner = { tone: CalloutTone; text: string };
const errorText = (e: unknown) => e instanceof Error ? e.message : '请求失败，请核对服务状态';
const active = (job: Job | null | undefined) => !!job && ['running', 'paused', 'review'].includes(job.status);

export function useCrossEx(onExpired: () => void, retired: boolean) {
  const [draft, updateDraft] = useState(DEFAULT_DRAFT);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const dialog = useDialogGuard();
  const path = STATE_PATH(draft.short);
  const resource = useLiveResource<State>(path, { onExpired, intervalMs: 2000, timeoutMs: 15000, clearOnError: readAccessDenied });
  const { data: state, receivedAt, refresh, status } = resource;
  const clock = useCoarseNow(1000, receivedAt);
  const now = state && receivedAt ? state.now + Math.max(0, clock - receivedAt) : clock;
  const account = state?.account ?? null;
  const job = state?.job;
  const accountId = account?.uid;
  const busyJob = active(job);
  const unavailable = retired || status !== 'ready' || !receivedAt || clock - receivedAt > 12000;
  const [preview, setPreview] = useState<Preview | null>(null);
  useEffect(() => { setPreview(null); }, [accountId, job?.id, unavailable]);

  function edit(patch: Partial<Draft>) {
    if (lock.current) return;
    setPreview(null);
    updateDraft(current => ({ ...current, ...patch }));
  }

  // A changing mark must not resize a plan that is already waiting for confirmation.
  const livePreview = preview?.account.uid === accountId && preview?.plan.short === draft.short ? preview : null;
  const estimate = useMemo(() => {
    if (!state) return null;
    try {
      const plan = livePreview?.plan ?? toPlan(draft, state.market, account);
      const pricing = pricePlan(state.market, plan, now, account);
      return { plan, pricing, error: ownershipError(state, plan) };
    } catch (error) { return { plan: null, pricing: null, error: errorText(error) }; }
  }, [draft, state, account, livePreview, now]);

  const deny = unavailable ? '等待服务刷新'
    : !state?.configured ? '连接专用账户后可预览实盘'
      : !account || state.accountError ? '等待有效的账户快照'
        : busyJob ? '已有任务，请在上方查看进度'
          : draft.action === 'open' && account.openBlocked ? account.openBlocked
            : estimate?.error ?? (estimate?.pricing?.waitForSpread ? null : estimate?.pricing?.errors[0]) ?? null;
  const latest = useRef({ state, deny, preview: livePreview, unavailable });
  latest.current = { state, deny, preview: livePreview, unavailable };

  async function perform(work: () => Promise<void>) {
    if (lock.current || retired) return;
    lock.current = true;
    setBusy(true);
    setBanner(null);
    try { await work(); }
    catch (e) {
      if (e instanceof ApiError && e.status === 401) onExpired();
      setBanner({ tone: 'error', text: errorText(e) });
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  async function write(operation: Operation, body: Record<string, unknown>, stop?: ScopedTradeStop) {
    if (!dialog.isAlive()) return;
    setPreview(null);
    try {
      const result = await submitDomainTrade<Receipt>(
        'crossex', operation,
        requestId => writeTradeRequest(`/api/crossex/${operation}`, { ...body, requestId, confirm: true }, { timeoutMs: 30000 }),
        { accepts: value => typeof value?.message === 'string' && !!value.message, stop },
      );
      if (result.state !== 'cancelled') {
        setBanner({ tone: 'info', text: result.state === 'submitted' ? result.value.message : confirmedDomainTrade(result.requestId) });
      }
    } finally { await refresh(); }
  }

  const getPreview = () => perform(async () => {
    if (deny || !estimate?.plan || !account) return;
    const response = await api<Preview>('/api/crossex/preview', { body: { plan: estimate.plan }, timeoutMs: 25000 });
    if (!response?.previewId || response.account.uid !== latest.current.state?.account?.uid ||
        response.plan.short !== draft.short || response.plan.action !== draft.action || !Number.isFinite(response.expiresAt)) {
      throw new Error('预览与当前账户或组合不一致，请重新预览');
    }
    if (response.pricing.errors.length && !response.pricing.waitForSpread) throw new Error(response.pricing.errors.join(' · '));
    setPreview(response);
  });

  const start = () => perform(async () => {
    if (!livePreview || deny) return;
    const { previewId, plan, pricing, expiresAt } = livePreview;
    const message = [
      'CrossEx 账户 ' + livePreview.account.uid + ' · KORU/USDT',
      summary(plan),
      '预览首批 ' + pricing.next + ' 股，Gate 限价 ' + pricing.gateLimit + '，' + VENUE[plan.short] + ' 限价 ' + pricing.shortLimit,
      '实盘每批按最新盘口重新定价，未达价差时等待。确认后 24 小时内有效，超时暂停。两腿依次发送，可能只成交一腿。关闭页面不会停止任务。',
    ].join('\n');
    if (!await dialog.confirm(message, { title: '确认实盘' + (plan.action === 'open' ? '开仓' : '平仓'), confirmLabel: '确认发送实盘委托', tone: 'danger' })) return;
    const current = latest.current;
    if (current.preview?.previewId !== previewId || current.deny || expiresAt <= now + Math.max(0, Date.now() - clock)) {
      setPreview(null);
      throw new Error('预览已失效或行情条件变化，请重新核对');
    }
    await write('start', { previewId });
  });

  const setup = (credentials: Credentials | null) => perform(async () => {
    if (!state || unavailable || job?.status === 'running' || (busyJob && !credentials)) return;
    const save = !!credentials;
    const rotating = save && state.configured;
    const question = save
      ? (rotating ? '只允许同一 UID 重新验证，原任务和归属不变。' : '') +
        '将专用 API Key 和 Secret 保存到此服务的执行目录，用于读取账户及执行后续确认的实盘委托。请确保没有其他终端操作这三个合约。'
      : '移除此服务保存的 CrossEx 连接。不会撤销交易所 API Key，也不会平仓。';
    if (!await dialog.confirm(question, { title: rotating ? '更换 CrossEx 密钥' : save ? '连接 Gate CrossEx' : '移除 CrossEx 连接', confirmLabel: rotating ? '确认更换' : save ? '确认连接' : '确认移除', tone: 'danger' })) return;
    if (latest.current.unavailable || latest.current.state?.configured !== state.configured || latest.current.state?.account?.uid !== accountId) throw new Error('账户状态已变化，请重新核对');
    await write('setup', { credentials });
  });

  const leverage = (venue: Venue, value: string) => perform(async () => {
    if (!account || busyJob || unavailable || !/^[1-9]\d{0,2}$/.test(value)) return;
    const question = '将 CrossEx 账户 ' + account.uid + ' 的 ' + VENUE[venue] + ' KORU/USDT 杠杆从 ' +
      account.leverage[venue] + '× 调至 ' + value + '×。此操作修改交易所设置，只影响当前合约。';
    if (!await dialog.confirm(question, { title: '修改实盘杠杆', confirmLabel: '确认修改杠杆', tone: 'danger' })) return;
    if (latest.current.unavailable || latest.current.state?.account?.uid !== account.uid ||
        latest.current.state.account.leverage[venue] !== account.leverage[venue]) throw new Error('账户或杠杆已变化，请重新核对');
    await write('leverage', { venue, leverage: value, uid: account.uid });
  });

  const control = (action: Control) => perform(async () => {
    if (!job) return;
    const body = { action, jobId: job.id };
    const label = { pause: '暂停', resume: '继续实盘', stop: '停止任务', reconcile: '核对订单与持仓', handoff: '确认外部全平' }[action];
    const what = action === 'resume' ? '继续执行原计划，有效期重新计为 24 小时，仍有单腿成交风险。\n' + summary(job.plan)
      : action === 'handoff' ? '仅在已人工平掉三个场所全部 KORU 仓位，且任务最后更新已满 10 秒后确认。服务将间隔 3 秒复查空仓，核实后清除本模块持仓并终止原计划。此操作不会下单。'
        : action === 'reconcile' ? '按原编号查询委托并与实际持仓核对。此操作不会补单、平仓或清除本地持仓。'
          : '停止追加新批次。当前批次可能继续发出对冲腿。已有仓位不会自动平仓。' + (action === 'pause' ? '稍后可继续。' : '此任务不能恢复。');
    const confirm = (original?: string) => dialog.confirm(scopedStopQuestion(original, '任务 ' + job.id + '\n' + what), {
      title: 'CrossEx · ' + label, confirmLabel: action === 'handoff' ? '确认已全平并交接' : '确认' + label,
      tone: action === 'resume' || action === 'stop' || action === 'handoff' ? 'danger' : 'default',
    });
    const same = (current: State | null) => dialog.isAlive() && current?.job?.id === job.id && current.job.status === job.status;
    if (action === 'stop' || action === 'pause') {
      await write('control', body, {
        target: action + '/' + job.id, confirmFirst: true, confirm,
        visible: () => same(latest.current.state), current: async () => same(await api<State>(path)),
      });
    } else if (await confirm()) {
      if (latest.current.unavailable || !same(latest.current.state)) throw new Error('任务状态已变化，请重新核对');
      await write('control', body);
    }
  });

  return {
    draft, edit, estimate, preview: livePreview, clearPreview: () => setPreview(null), getPreview, start,
    state, resource, busy, banner, busyJob, unavailable, now, deny, setup, leverage, control,
  };
}

export type CrossExVM = ReturnType<typeof useCrossEx>;
