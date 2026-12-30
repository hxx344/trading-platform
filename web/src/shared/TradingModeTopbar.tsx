import { Lock, ShieldCheck } from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { SecurityStatusView } from '../../../src/security/types.ts';
import { api, ApiError } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { SECURITY_STATUS_PATH, tradingModeCompactRemaining } from '../settings/security-audit-form.ts';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';
import { subscribeTradingModeSync } from './trading-mode-state.ts';

const STATUS_POLL_MS = 300_000;

const ActiveTradingPill = memo(function ActiveTradingPill({
  expiresAt,
  locking,
  onLock,
  onLocalExpire,
}: {
  expiresAt: number;
  locking: boolean;
  onLock: () => void;
  onLocalExpire: () => void;
}) {
  const now = useCoarseNow(60_000, expiresAt);
  const compact = tradingModeCompactRemaining(expiresAt, now);

  useEffect(() => {
    if (!compact) onLocalExpire();
  }, [compact, onLocalExpire]);

  if (!compact) return null;
  const text = compact.mins ? `${compact.hours}${compact.mins}` : compact.hours;
  return (
    <div
      className="trading-mode-pill active"
      data-topbar-trading-mode="active"
      title={`交易模式已开启（剩余 ${text}），覆盖日常交易、调杠杆与改策略参数`}
    >
      <span className="tm-status">
        <ShieldCheck size={14} aria-hidden="true" />
        <span className="tm-label">交易中</span>
        <span className="tm-time" data-topbar-trading-remaining="">
          {compact.hours}
          {compact.mins ? <span className="tm-mins">{compact.mins}</span> : null}
        </span>
      </span>
      <button
        type="button"
        className="tm-lock-btn"
        data-topbar-trading-lock=""
        disabled={locking}
        aria-label="退出交易模式并锁定"
        title="立即退出交易模式并锁定"
        onClick={onLock}
      >
        <Lock size={12} aria-hidden="true" />
        <span className="tm-lock-text">{locking ? '锁定中…' : '锁定'}</span>
      </button>
    </div>
  );
});

export const TradingModeTopbar = memo(function TradingModeTopbar({
  enabled,
  onExpired,
}: {
  enabled: boolean;
  onExpired: () => void;
}) {
  const dialog = useDialogGuard();
  const statusRes = useLiveResource<SecurityStatusView>(SECURITY_STATUS_PATH, {
    intervalMs: STATUS_POLL_MS,
    enabled,
    onExpired,
  });
  const latestDataRef = useRef<SecurityStatusView | null>(statusRes.data);
  latestDataRef.current = statusRes.data;
  const [override, setOverride] = useState<{ expiresAt: number | null; baseData: SecurityStatusView | null } | null>(null);
  const [locking, setLocking] = useState(false);
  const lockingRef = useRef(false);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  useEffect(() => {
    if (!enabled) {
      setOverride(null);
      return undefined;
    }
    return subscribeTradingModeSync(event => {
      if (event.kind === 'issued') {
        setOverride({ expiresAt: event.expiresAt, baseData: latestDataRef.current });
      } else if (event.kind === 'cleared') {
        setOverride({ expiresAt: null, baseData: latestDataRef.current });
      } else {
        setOverride(null);
      }
      void statusRes.refresh();
    });
  }, [enabled, statusRes.refresh]);

  useEffect(() => {
    if (override && statusRes.status === 'ready' && statusRes.data !== null && statusRes.data !== override.baseData) {
      setOverride(null);
    }
  }, [override, statusRes.status, statusRes.data]);

  const handleLocalExpire = useCallback(() => {
    setOverride({ expiresAt: null, baseData: latestDataRef.current });
    void statusRes.refresh();
  }, [statusRes.refresh]);

  const handleLock = useCallback(() => {
    if (lockingRef.current) return;
    lockingRef.current = true;
    setLocking(true);
    void api('/api/security/trading-mode/exit', { body: {} })
      .catch(error => {
        if (error instanceof ApiError && error.status === 401) {
          onExpired();
          return;
        }
        void statusRes.refresh();
        if (!dialog.isAlive()) return;
        const detail = error instanceof Error && error.message ? error.message : '无法完成锁定请求，请重试或前往安全设置核对状态';
        void dialog.alert(detail, { title: '锁定交易模式失败', okLabel: '知道了' });
      })
      .finally(() => {
        lockingRef.current = false;
        if (aliveRef.current) setLocking(false);
      });
  }, [dialog, onExpired, statusRes.refresh]);

  if (!enabled) return null;

  const stepUp = statusRes.data?.stepUp;
  const serverGrant = stepUp?.tradingMode ?? null;
  const serverExpiresAt = serverGrant && statusRes.receivedAt !== null
    ? statusRes.receivedAt + serverGrant.remainingMs
    : null;
  const expiresAt = override ? override.expiresAt : serverExpiresAt;
  const stepUpActive = Boolean(stepUp?.active) || (expiresAt !== null && expiresAt > Date.now());
  if (!stepUpActive) return null;

  if (expiresAt !== null && expiresAt > Date.now()) {
    return (
      <ActiveTradingPill
        expiresAt={expiresAt}
        locking={locking}
        onLock={handleLock}
        onLocalExpire={handleLocalExpire}
      />
    );
  }

  return (
    <a
      className="trading-mode-pill locked"
      href="#/settings"
      data-topbar-trading-mode="locked"
      title="交易模式未开启（操作时将二次验证，也可在安全设置中提前开启）"
    >
      <Lock size={13} aria-hidden="true" />
      <span>交易已锁</span>
    </a>
  );
});
