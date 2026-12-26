import { strOrNull, type JsonObj } from '../types.ts';
import { addressHash } from './store.ts';

type Action = 'tokentx' | 'txlist' | 'tokennfttx';

// 只用来源自身的稳定字段核对出现次数。交易级属性另存，不能用其他来源补齐后的字段辨认一条转账。
export function sourceKey(action: Action, row: JsonObj) {
  const fields = [action, row.hash, row.from, row.to, row.timeStamp];
  if (action === 'txlist') fields.push(row.value, row.gasUsed, row.gasPrice, row.isError);
  else {
    fields.push(row.contractAddress, row.logIndex == null ? null : Number(row.logIndex));
    if (action === 'tokentx') fields.push(row.value, row.tokenDecimal);
    else fields.push(row.tokenID);
  }
  return Number(row.blockNumber) + ':' + addressHash(JSON.stringify(fields.map(v => String(v ?? '').trim())));
}

export function methodSelector(row: JsonObj, strict = true): string | null {
  const method = strOrNull(row.methodId)?.match(/^0x[\da-f]{8}$/i)?.[0]?.toLowerCase();
  const input = strOrNull(row.input)?.match(/^0x[\da-f]{8}/i)?.[0]?.toLowerCase();
  if (strict && method && input && method !== input) throw new Error('交易方法与调用数据不符');
  return method ?? input ?? null;
}

// 每个属性独立编码，增加新属性不改变旧键。只保存交易哈希摘要和序号/方法，不保存调用数据。
export class WalletFacts {
  private readonly values = new Map<string, string>();

  constructor(previous: readonly string[]) {
    for (const key of previous) {
      if (!/^\d+:(?:index|method):[0-9a-f]{16}:/.test(key)) continue;
      const split = key.lastIndexOf(':');
      this.merge(key.slice(0, split), key.slice(split + 1));
    }
  }

  private merge(key: string, value: string) {
    const old = this.values.get(key);
    if (old !== undefined && old !== value) throw new Error('交易序号或方法冲突');
    this.values.set(key, value);
  }

  observe(row: JsonObj, normal: boolean) {
    const block = Number(row.blockNumber), hash = addressHash(String(row.hash));
    const raw = String(row.transactionIndex ?? '').trim();
    if (raw) {
      const index = Number(raw);
      if (!/^(?:\d+|0x[\da-f]+)$/i.test(raw) || !Number.isSafeInteger(index)) throw new Error('交易序号无效');
      this.merge(block + ':index:' + hash, String(index));
    }
    const method = normal && methodSelector(row);
    if (method) this.merge(block + ':method:' + hash, method);
  }

  index(row: JsonObj) {
    const index = this.values.get(Number(row.blockNumber) + ':index:' + addressHash(String(row.hash)));
    return index === undefined ? undefined : Number(index);
  }

  method(row: JsonObj) {
    return this.values.get(Number(row.blockNumber) + ':method:' + addressHash(String(row.hash))) ?? null;
  }

  keys() {
    return [...this.values].map(([key, value]) => key + ':' + value);
  }
}
