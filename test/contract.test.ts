// Offline checks of the contract probe kit (probes/lib): signing against independent implementations, the write guard
// and report redaction. The ASTER transfer probe went with the pairs (docs/pair-removal.md). No test here opens a network connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { TypedDataEncoder, Wallet, keccak256 as ethersKeccak, recoverAddress } from 'ethers';
import { bybitAuthHeaders } from '../src/vendor/bybit.mjs';
import { addressOf, asterDigest, keccak256, pythonUrlencode, signAsterMessage } from '../probes/lib/eip712.ts';
import { bybitHeaders } from '../probes/lib/bybit-sign.ts';
import { ProbeAbort, liveAllowed, parseEnvFile, positiveDecimal, redact } from '../probes/lib/common.ts';

const hex = (bytes: Uint8Array): string => '0x' + Buffer.from(bytes).toString('hex');
const DOMAIN = { name: 'AsterSignTransaction', version: '1', chainId: 1666, verifyingContract: '0x0000000000000000000000000000000000000000' };
const TYPES = { Message: [{ name: 'msg', type: 'string' }] };

test('契约探测：keccak-256 在各个分组边界上与 ethers 一致', () => {
  for (const length of [0, 1, 31, 32, 55, 135, 136, 137, 271, 272, 273, 1000]) {
    const input = randomBytes(length);
    assert.equal(hex(keccak256(input)), ethersKeccak(input), `长度 ${length}`);
  }
});

test('契约探测：私钥推导地址、EIP-712 摘要与签名与 ethers 逐字节一致，签名可恢复出签名地址', async () => {
  for (let round = 0; round < 12; round++) {
    const wallet = Wallet.createRandom(), message = pythonUrlencode({ toAccountAddress: wallet.address.toLowerCase(), asset: 'USD1', amount: String(round + 1) + '.5', nonce: String(1_700_000_000_000_000 + round), signer: wallet.address });
    assert.equal(addressOf(wallet.privateKey), wallet.address.toLowerCase());
    assert.equal(hex(asterDigest(message)), TypedDataEncoder.hash(DOMAIN, TYPES, { msg: message }));
    const signature = signAsterMessage(message, wallet.privateKey);
    assert.equal(signature, await wallet.signTypedData(DOMAIN, TYPES, { msg: message }));
    assert.equal(recoverAddress(asterDigest(message), signature), wallet.address);
  }
});

test('契约探测：参数编码与 Python urlencode 相同（空格为加号，~ 不转义，其余按 UTF-8 百分号转义）', () => {
  assert.equal(pythonUrlencode({ a: '1', kindType: 'FUTURE_FUTURE', note: 'a b~c*d/é', 'k&': 'v=1' }), 'a=1&kindType=FUTURE_FUTURE&note=a+b~c%2Ad%2F%C3%A9&k%26=v%3D1');
});

test('契约探测：Bybit 请求头签名与工作台现有实现一致', () => {
  const credentials = { apiKey: 'key-' + randomBytes(6).toString('hex'), apiSecret: randomBytes(16).toString('hex') };
  const payload = JSON.stringify({ category: 'UTA_USDT', symbol: 'CLUSDT', size: '0.1' });
  assert.deepEqual(bybitHeaders(credentials, '1700000000000', '5000', payload), bybitAuthHeaders(credentials, { timestamp: '1700000000000', recvWindow: '5000', payload }));
});

test('契约探测：不带 --live 不允许写；--live 必须带与本次参数一致的确认短语', () => {
  assert.equal(liveAllowed({}, 'aster-transfer-1-USD1-nonce0'), false);
  assert.throws(() => liveAllowed({ confirm: 'aster-transfer-1-USD1-nonce0' }, 'aster-transfer-1-USD1-nonce0'), ProbeAbort);
  assert.throws(() => liveAllowed({ live: true }, 'aster-transfer-1-USD1-nonce0'), ProbeAbort);
  assert.throws(() => liveAllowed({ live: true, confirm: 'aster-transfer-1-USD1-nonce0' }, 'aster-transfer-2-USD1-nonce0'), ProbeAbort);
  assert.equal(liveAllowed({ live: true, confirm: 'aster-transfer-1-USD1-nonce0' }, 'aster-transfer-1-USD1-nonce0'), true);
});

test('契约探测：报告隐去密钥、签名与账户编号，地址只保留首尾', () => {
  const secret = randomBytes(32).toString('hex'), address = '0x' + 'ab'.repeat(20);
  const cleaned = JSON.stringify(redact({ signature: '0xdead', userID: 12345, apiKey: 'k', nested: [{ msg: `bad key ${secret} for ${address}`, [address]: 1 }], amount: '1.5' }, [secret]));
  assert.ok(!cleaned.includes(secret) && !cleaned.includes(address) && !cleaned.includes('0xdead') && !cleaned.includes('12345'));
  assert.ok(cleaned.includes('0xabab…abab') && cleaned.includes('"amount":"1.5"'));
});

test('契约探测：env 文件解析与金额校验', () => {
  assert.deepEqual(parseEnvFile('# c\nA_USER=0x1\nexport B="x y"\n\nbad line\nC=\'q\'\n'), { A_USER: '0x1', B: 'x y', C: 'q' });
  assert.equal(positiveDecimal('1.50', '--amount', 8), '1.5');
  for (const bad of ['0', '-1', '1e3', '1.123456789', '', undefined]) assert.throws(() => positiveDecimal(bad, '--amount', 8), ProbeAbort);
});
