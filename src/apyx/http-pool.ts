// Apyx 共享 60s HTTP Keep-Alive 连接池：薄包装复用 src/eth/http-pool.ts，保持原有导出名与语义完全兼容。
export {
  ETH_KEEP_ALIVE_TIMEOUT_MS as APYX_KEEP_ALIVE_TIMEOUT_MS,
  ETH_KEEP_ALIVE_MAX_TIMEOUT_MS as APYX_KEEP_ALIVE_MAX_TIMEOUT_MS,
  ETH_KEEP_ALIVE_CONNECTIONS as APYX_KEEP_ALIVE_CONNECTIONS,
  ETH_KEEP_ALIVE_CONNECT_TIMEOUT_MS as APYX_KEEP_ALIVE_CONNECT_TIMEOUT_MS,
  createKeepAlivePool,
  getSharedKeepAlivePool,
  closeSharedKeepAlivePool,
  fetchWithKeepAlive,
  createKeepAliveFetch,
  type EthFetchImpl as ApyxFetchImpl,
  type KeepAlivePoolOptions,
  type KeepAliveDispatcherLike,
  type KeepAliveHttpPool,
} from '../eth/http-pool.ts';
