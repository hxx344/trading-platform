// 仅共享“需要上报”的提示，刷新或切换标签后仍可响应操作。提示不参与鉴权。
const hint = 'tp.trading-activity';
let inPage = false;

export function trackTradingActivity(active: boolean): void {
  inPage = active;
  try {
    if (active) localStorage.setItem(hint, '1');
    else localStorage.removeItem(hint);
  } catch { /* 存储被禁时仅本页跟踪，服务端仍按空闲期限锁定。 */ }
}

function enabled(): boolean {
  try { return localStorage.getItem(hint) === '1'; } catch { return inPage; }
}

export function watchTradingActivity(): () => void {
  let last = -Infinity;
  const events = ['pointerdown', 'keydown', 'wheel'] as const;
  function onActivity(event: Event) {
    if (!event.isTrusted || document.visibilityState !== 'visible' || !document.hasFocus() ||
        (event instanceof KeyboardEvent && event.repeat) || performance.now() - last < 10_000 || !enabled()) return;
    last = performance.now();
    // 没有后台定时器或自动重试。仅服务端收到时仍有效的授权可以记录活动。
    void fetch('/api/security/trading-mode/activity', {
      method: 'POST', credentials: 'same-origin', body: '{}', signal: AbortSignal.timeout(5_000),
      headers: { 'content-type': 'application/json', 'x-pa-executor': '1' },
    }).then(async response => {
      if (response.ok && (await response.json()).active === false) trackTradingActivity(false);
    }).catch(() => { /* 离线或请求失败不补报 */ });
  }
  for (const event of events) window.addEventListener(event, onActivity, { capture: true, passive: true });
  return () => {
    for (const event of events) window.removeEventListener(event, onActivity, true);
  };
}
