// 工作线程只带代理相关的环境变量（L211）：不把主线程的完整环境块或凭据传进去。
// 供 Var/Lighter 录制与领跑线程、Aster 接针工作线程共用（执行进程不得依赖 src/varlighter/*）。
const PROXY_ENV_KEYS = ['NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'] as const;

export function proxyEnvOnly(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of PROXY_ENV_KEYS) {
    const value = source[key];
    if (typeof value === 'string' && value !== '') out[key] = value;
  }
  return out;
}
