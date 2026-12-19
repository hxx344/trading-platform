// 零依赖低延迟 WebSocket 客户端测试（docs/dexspread.md 第 56 节）：
// 覆盖：禁用 Sec-WebSocket-Extensions、101 同包尾随帧、TCP 拆包/黏包、分片消息与交错 ping/pong、发送掩码、
// 违规扩展/RSV1/错误 Accept 拒绝、connectTimeout、幂等 close 状态机、连接被拒单次 onclose、TLS 证书拒绝与代理回退。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { LowLatencyWebSocket, createLowLatencyWs, envHasProxyFor, resolveHostIps } from '../src/varlighter/low-latency-ws.ts';

function trackServer(t: TestContext, srv: net.Server | tls.Server): void {
  const sockets = new Set<net.Socket>();
  const attach = (sock: net.Socket) => {
    sockets.add(sock);
    sock.on('error', () => {});
    sock.once('close', () => sockets.delete(sock));
  };
  srv.on('connection', attach);
  if (srv instanceof tls.Server) {
    srv.on('secureConnection', attach);
    srv.on('tlsClientError', () => {});
  }
  t.after(() => new Promise<void>(resolve => {
    for (const s of sockets) s.destroy();
    srv.close(() => resolve());
  }));
}

async function waitUntil(pred: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() >= deadline) return;
    await new Promise(r => setTimeout(r, 5));
  }
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeServerFrame(opcode: number, payload: Buffer, opts: { fin?: boolean; rsv1?: boolean } = {}): Buffer {
  const fin = opts.fin ?? true;
  const rsv1 = opts.rsv1 ?? false;
  const b0 = (fin ? 0x80 : 0) | (rsv1 ? 0x40 : 0) | (opcode & 0x0f);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([b0, len]);
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = b0;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = b0;
    header[1] = 127;
    header.writeUInt32BE(Math.floor(len / 0x1_0000_0000), 2);
    header.writeUInt32BE(len >>> 0, 6);
  }
  return Buffer.concat([header, payload]);
}

function decodeClientFrames(buf: Buffer): { frames: { opcode: number; masked: boolean; payload: Buffer }[]; rest: Buffer } {
  const frames: { opcode: number; masked: boolean; payload: Buffer }[] = [];
  let off = 0;
  while (buf.length - off >= 2) {
    const opcode = buf[off]! & 0x0f;
    const masked = (buf[off + 1]! & 0x80) !== 0;
    let len = buf[off + 1]! & 0x7f;
    let hdr = 2;
    if (len === 126) {
      if (buf.length - off < 4) break;
      len = buf.readUInt16BE(off + 2);
      hdr = 4;
    } else if (len === 127) {
      if (buf.length - off < 10) break;
      len = buf.readUInt32BE(off + 2) * 0x1_0000_0000 + buf.readUInt32BE(off + 6);
      hdr = 10;
    }
    const maskLen = masked ? 4 : 0;
    if (buf.length - off < hdr + maskLen + len) break;
    const rawPayload = Buffer.from(buf.subarray(off + hdr + maskLen, off + hdr + maskLen + len));
    if (masked) {
      const mask = buf.subarray(off + hdr, off + hdr + 4);
      for (let i = 0; i < rawPayload.length; i++) rawPayload[i] = rawPayload[i]! ^ mask[i & 3]!;
    }
    frames.push({ opcode, masked, payload: rawPayload });
    off += hdr + maskLen + len;
  }
  return { frames, rest: Buffer.from(buf.subarray(off)) };
}

test('envHasProxyFor：按 NODE_USE_ENV_PROXY 与 NO_PROXY 判定是否走代理回退', { timeout: 10_000 }, () => {
  const wssUrl = new URL('wss://fstream.binance.com/public/ws');
  const wsUrl = new URL('ws://127.0.0.1:8080/ws');

  assert.equal(envHasProxyFor(wssUrl, { HTTPS_PROXY: 'http://127.0.0.1:7890' }), false, '未开 NODE_USE_ENV_PROXY=1 时不走代理');
  assert.equal(envHasProxyFor(wssUrl, { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:7890' }), true);
  assert.equal(envHasProxyFor(wssUrl, { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:7890' }), false, 'wss 不读取 HTTP_PROXY');
  assert.equal(envHasProxyFor(wssUrl, { NODE_USE_ENV_PROXY: '1', all_proxy: 'socks5://127.0.0.1:1080' }), true);
  assert.equal(envHasProxyFor(wssUrl, { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: '.binance.com:443,localhost' }), false);
  assert.equal(envHasProxyFor(wssUrl, { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: '*.binance.com' }), false);
  assert.equal(envHasProxyFor(wssUrl, { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:7890', no_proxy: '*' }), false);
  assert.equal(envHasProxyFor(wsUrl, { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:7890' }), true);

  let fallbackUrl = '';
  const fb = createLowLatencyWs('wss://fstream.binance.com/public/ws', {
    env: { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:7890' },
    fallback: url => {
      fallbackUrl = url;
      return { readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} };
    },
  });
  assert.equal(fallbackUrl, 'wss://fstream.binance.com/public/ws');
  assert.equal(fb.lowLatency, undefined);
});

test('低延迟 WS：禁压缩握手、101 同包尾随帧、拆包黏包、分片与交错 Ping/Pong、发送掩码与干净关闭', { timeout: 10_000 }, async t => {
  let reqRaw = '';
  const serverReceived: { opcode: number; masked: boolean; text: string }[] = [];
  let serverConn: net.Socket | null = null;

  const server = net.createServer(conn => {
    serverConn = conn;
    let upgraded = false;
    let buf: Buffer = Buffer.alloc(0);
    conn.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        reqRaw = buf.subarray(0, end).toString('latin1');
        buf = Buffer.from(buf.subarray(end + 4));
        const keyMatch = /sec-websocket-key:\s*([^\r\n]+)/i.exec(reqRaw);
        const accept = createHash('sha1').update(`${keyMatch![1]!.trim()}${WS_GUID}`).digest('base64');
        upgraded = true;
        const resp = [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          '',
          '',
        ].join('\r\n');
        const trailing = encodeServerFrame(0x1, Buffer.from('{"hello":"trailing"}'));
        // 与 101 响应同包发出尾随数据帧
        conn.write(Buffer.concat([Buffer.from(resp, 'latin1'), trailing]));
        return;
      }
      const decoded = decodeClientFrames(buf);
      buf = decoded.rest;
      for (const f of decoded.frames) {
        serverReceived.push({ opcode: f.opcode, masked: f.masked, text: f.payload.toString('utf8') });
        if (f.opcode === 0x8) {
          conn.write(encodeServerFrame(0x8, Buffer.alloc(0)));
          conn.end();
        }
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  trackServer(t, server);
  const addr = server.address() as net.AddressInfo;

  const states: number[] = [];
  const messages: string[] = [];
  let errors = 0;
  let closes = 0;
  let opened!: () => void;
  const openDone = new Promise<void>(r => { opened = r; });

  const ws = createLowLatencyWs(`ws://127.0.0.1:${addr.port}/public/ws`, { env: {} });
  assert.equal(ws.lowLatency, true);
  assert.equal(ws.readyState, 0);
  assert.throws(() => ws.send('before-open'), /尚未处于已连接状态/);
  states.push(ws.readyState);

  ws.onopen = () => {
    states.push(ws.readyState);
    ws.send('{"method":"SUBSCRIBE"}');
    opened();
  };
  ws.onmessage = e => { messages.push(String(e.data)); };
  ws.onerror = () => { errors++; };
  ws.onclose = () => {
    states.push(ws.readyState);
    closes++;
  };

  await openDone;
  await waitUntil(() => messages.length >= 1 && serverReceived.length >= 1);

  assert.equal(/sec-websocket-extensions/i.test(reqRaw), false, '握手请求不发送 Sec-WebSocket-Extensions');
  assert.equal(/permessage-deflate/i.test(reqRaw), false);
  assert.deepEqual(messages, ['{"hello":"trailing"}'], '101 同包尾随帧立即投递');
  assert.equal(serverReceived.length, 1);
  assert.equal(serverReceived[0]!.masked, true, '客户端发出帧必须带掩码');
  assert.equal(serverReceived[0]!.text, '{"method":"SUBSCRIBE"}');

  // 发送 >126 字节负载（16-bit 长度），按单字节拆包投递；再发分片文本帧，中间插入 ping 帧
  const longText = JSON.stringify({ sym: 'NVDAUSDT', pad: 'x'.repeat(180) });
  const longFrame = encodeServerFrame(0x1, Buffer.from(longText));
  for (let i = 0; i < longFrame.length; i += 3) {
    serverConn!.write(longFrame.subarray(i, i + 3));
  }
  const frag1 = encodeServerFrame(0x1, Buffer.from('{"part":'), { fin: false });
  const ping = encodeServerFrame(0x9, Buffer.from('hb'));
  const frag2 = encodeServerFrame(0x0, Buffer.from('"ok"}'), { fin: true });
  serverConn!.write(Buffer.concat([frag1, ping, frag2]));

  await waitUntil(() => messages.length >= 3 && serverReceived.some(f => f.opcode === 0xA));
  assert.deepEqual(messages, ['{"hello":"trailing"}', longText, '{"part":"ok"}']);
  const pongFrame = serverReceived.find(f => f.opcode === 0xA);
  assert.ok(pongFrame, '收到分片中间交错的 ping 立刻回复 pong');
  assert.equal(pongFrame.masked, true);
  assert.equal(pongFrame.text, 'hb');

  // 幂等 close：0/1 -> 2 -> 3，onclose 最多一次，close 后不再收消息
  ws.close();
  assert.equal(ws.readyState, 2);
  ws.close();
  await waitUntil(() => closes >= 1 && ws.readyState === 3);
  assert.equal(ws.readyState, 3);
  assert.equal(closes, 1);
  assert.equal(errors, 0);
  assert.deepEqual(states, [0, 1, 3]);
  assert.doesNotThrow(() => ws.send('after-close'), 'P1-10: CLOSED 态 send 不应同步抛错');
});

test('低延迟 WS：拒绝违规扩展与 RSV1、拒绝错误 Accept、连接被拒不漏错误', { timeout: 10_000 }, async t => {
  const modeRef = { mode: 'ext' as 'ext' | 'bad_accept' | 'rsv1' };
  const server = net.createServer(conn => {
    let buf: Buffer = Buffer.alloc(0);
    conn.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const req = buf.subarray(0, end).toString('latin1');
      const keyMatch = /sec-websocket-key:\s*([^\r\n]+)/i.exec(req);
      const accept = modeRef.mode === 'bad_accept'
        ? 'INVALID_ACCEPT=='
        : createHash('sha1').update(`${keyMatch![1]!.trim()}${WS_GUID}`).digest('base64');
      const extra = modeRef.mode === 'ext' ? 'Sec-WebSocket-Extensions: permessage-deflate\r\n' : '';
      const resp = `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${extra}\r\n`;
      if (modeRef.mode === 'rsv1') {
        conn.write(Buffer.concat([Buffer.from(resp, 'latin1'), encodeServerFrame(0x1, Buffer.from('bad'), { rsv1: true })]));
      } else {
        conn.write(resp, 'latin1');
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  trackServer(t, server);
  const addr = server.address() as net.AddressInfo;

  for (const mode of ['ext', 'bad_accept', 'rsv1'] as const) {
    modeRef.mode = mode;
    let errCount = 0;
    let closeCount = 0;
    let msgCount = 0;
    await new Promise<void>(resolve => {
      const ws = createLowLatencyWs(`ws://127.0.0.1:${addr.port}/ws`, { env: {} });
      ws.onmessage = () => { msgCount++; };
      ws.onerror = () => { errCount++; };
      ws.onclose = () => { closeCount++; resolve(); };
    });
    assert.equal(msgCount, 0, `${mode} 不得投递消息`);
    assert.equal(errCount, 1, `${mode} 触发一次错误`);
    assert.equal(closeCount, 1, `${mode} 触发一次关闭`);
  }

  // 端口关闭时连接被拒：单次 onerror + 单次 onclose
  const probe = net.createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const deadPort = (probe.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));

  let refusedErr = 0;
  let refusedClose = 0;
  let refusedState = -1;
  await new Promise<void>(resolve => {
    const ws = createLowLatencyWs(`ws://127.0.0.1:${deadPort}/ws`, { env: {} });
    ws.onerror = () => { refusedErr++; };
    ws.onclose = () => { refusedClose++; refusedState = ws.readyState; resolve(); };
  });
  assert.equal(refusedErr, 1);
  assert.equal(refusedClose, 1);
  assert.equal(refusedState, 3);
});

test('低延迟 WS：connectTimeoutMs 超时断连、服务端主动 Close 帧与 WSS 证书拒绝', { timeout: 10_000 }, async t => {
  const silentSrv = net.createServer(conn => {
    conn.on('data', () => { /* 不回复 101，测试超时 */ });
  });
  await new Promise<void>(resolve => silentSrv.listen(0, '127.0.0.1', resolve));
  trackServer(t, silentSrv);
  const silentPort = (silentSrv.address() as net.AddressInfo).port;

  let timeoutErr = '';
  let timeoutClose = 0;
  await new Promise<void>(resolve => {
    const ws = createLowLatencyWs(`ws://127.0.0.1:${silentPort}/ws`, { connectTimeoutMs: 40, env: {} });
    ws.onerror = e => { timeoutErr = String((e as { message?: string })?.message ?? ''); };
    ws.onclose = () => { timeoutClose++; resolve(); };
  });
  assert.match(timeoutErr, /超时/);
  assert.equal(timeoutClose, 1);

  // 服务端主动发 0x8 Close 帧：客户端回 Close 并单次触发 onclose
  const closeSrv = net.createServer(conn => {
    let buf: Buffer = Buffer.alloc(0);
    let closeTimer: ReturnType<typeof setTimeout> | null = null;
    conn.once('close', () => {
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
    });
    conn.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const req = buf.subarray(0, end).toString('latin1');
      const keyMatch = /sec-websocket-key:\s*([^\r\n]+)/i.exec(req);
      if (!keyMatch) return;
      const accept = createHash('sha1').update(`${keyMatch[1]!.trim()}${WS_GUID}`).digest('base64');
      buf = Buffer.alloc(0);
      conn.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`, 'latin1');
      closeTimer = setTimeout(() => {
        closeTimer = null;
        if (conn.destroyed || !conn.writable) return;
        const closePayload = Buffer.alloc(2);
        closePayload.writeUInt16BE(1000, 0);
        conn.write(encodeServerFrame(0x8, closePayload));
      }, 15);
      closeTimer.unref?.();
    });
  });
  await new Promise<void>(resolve => closeSrv.listen(0, '127.0.0.1', resolve));
  trackServer(t, closeSrv);
  const closePort = (closeSrv.address() as net.AddressInfo).port;
  let srvClosed = 0;
  let finalState = -1;
  await new Promise<void>(resolve => {
    const ws = createLowLatencyWs(`ws://127.0.0.1:${closePort}/ws`, { env: {} });
    ws.onclose = () => { srvClosed++; finalState = ws.readyState; resolve(); };
  });
  assert.equal(srvClosed, 1);
  assert.equal(finalState, 3);

  // TLS 证书与身份校验：
  // 1) 未授信自签名证书必须被拒绝；
  // 2) IP 字面量 URL 按 IP SAN 校验证书（正确 IP 通过，错 IP 拒绝）；
  // 3) 指定解析 ip 连域名 URL 时保留 SNI 与 DNS SAN 校验（匹配通过，不匹配拒绝）。
  const derLen = (n: number): Buffer => {
    if (n < 128) return Buffer.from([n]);
    const a: number[] = [];
    for (let v = n; v > 0; v >>= 8) a.unshift(v & 0xff);
    return Buffer.from([0x80 | a.length, ...a]);
  };
  const der = (tag: number, ...parts: Buffer[]): Buffer => {
    const body = Buffer.concat(parts);
    return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
  };
  const oid = (s: string): Buffer => {
    const nums = s.split('.').map(Number);
    const out = [40 * nums[0]! + nums[1]!];
    for (const v of nums.slice(2)) {
      const bytes = [v & 0x7f];
      for (let x = v >> 7; x > 0; x >>= 7) bytes.unshift((x & 0x7f) | 0x80);
      out.push(...bytes);
    }
    return der(0x06, Buffer.from(out));
  };
  const makeSelfSignedCert = (cn: string, sanDns: string[], sanIp: string[]) => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    const alg = der(0x30, oid('1.2.840.10045.4.3.2'));
    const name = der(0x30, der(0x31, der(0x30, oid('2.5.4.3'), der(0x0c, Buffer.from(cn)))));
    const yr = new Date().getUTCFullYear() % 100;
    const fmtYr = (y: number) => String((y + 100) % 100).padStart(2, '0');
    const validity = der(0x30, der(0x17, Buffer.from(`${fmtYr(yr - 1)}0101000000Z`)), der(0x17, Buffer.from(`${fmtYr(yr + 5)}0101000000Z`)));
    const sans = [
      ...sanDns.map(d => der(0x82, Buffer.from(d))),
      ...sanIp.map(ip => der(0x87, Buffer.from(ip.split('.').map(Number)))),
    ];
    const ext = der(0xa3, der(0x30, der(0x30, oid('2.5.29.17'), der(0x04, der(0x30, ...sans)))));
    const tbs = der(0x30, der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([1])), alg, name, validity, name, spki, ext);
    const sig = sign('sha256', tbs, privateKey);
    const certDer = der(0x30, tbs, alg, der(0x03, Buffer.concat([Buffer.from([0]), sig])));
    const b64 = certDer.toString('base64').match(/.{1,64}/g)!.join('\n');
    return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n` };
  };

  const ipCreds = makeSelfSignedCert('127.0.0.1', [], ['127.0.0.1']);
  const ipMismatchCreds = makeSelfSignedCert('127.0.0.2', [], ['127.0.0.2']);
  const domCreds = makeSelfSignedCert('ws.example.test', ['ws.example.test'], []);

  const startTlsWsServer = async (creds: { key: string | Buffer; cert: string }) => {
    const srv = tls.createServer(creds, conn => {
      let buf: Buffer = Buffer.alloc(0);
      conn.on('data', chunk => {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const req = buf.subarray(0, end).toString('latin1');
        const keyMatch = /sec-websocket-key:\s*([^\r\n]+)/i.exec(req);
        if (!keyMatch) return;
        const accept = createHash('sha1').update(`${keyMatch[1]!.trim()}${WS_GUID}`).digest('base64');
        buf = Buffer.alloc(0);
        conn.write(Buffer.concat([
          Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`, 'latin1'),
          encodeServerFrame(0x1, Buffer.from('{"tls":"ok"}')),
        ]));
      });
    });
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
    trackServer(t, srv);
    return (srv.address() as net.AddressInfo).port;
  };

  const ipPort = await startTlsWsServer(ipCreds);
  const ipBadPort = await startTlsWsServer(ipMismatchCreds);
  const domPort = await startTlsWsServer(domCreds);

  // 未授信证书必须被拒
  let untrustedErr = 0;
  let untrustedClose = 0;
  await new Promise<void>(resolve => {
    const ws = createLowLatencyWs(`wss://127.0.0.1:${ipPort}/ws`, { env: {} });
    ws.onerror = () => { untrustedErr++; };
    ws.onclose = () => { untrustedClose++; resolve(); };
  });
  assert.equal(untrustedErr, 1);
  assert.equal(untrustedClose, 1);

  // IP 字面量 URL + 匹配 IP SAN 证书通过校验并收帧
  const ipMsgs: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const ws = createLowLatencyWs(`wss://127.0.0.1:${ipPort}/ws`, { ca: ipCreds.cert, env: {} });
    ws.onmessage = e => { ipMsgs.push(String(e.data)); ws.close(); };
    ws.onerror = e => reject(new Error(String((e as { message?: string })?.message ?? 'unexpected tls error')));
    ws.onclose = () => resolve();
  });
  assert.deepEqual(ipMsgs, ['{"tls":"ok"}']);

  // IP 字面量 URL + 不匹配 IP SAN 证书必须被拒
  let ipSanErr = '';
  await new Promise<void>(resolve => {
    const ws = createLowLatencyWs(`wss://127.0.0.1:${ipBadPort}/ws`, { ca: ipMismatchCreds.cert, env: {} });
    ws.onerror = e => { ipSanErr = String((e as { message?: string })?.message ?? ''); };
    ws.onclose = () => resolve();
  });
  assert.match(ipSanErr, /127\.0\.0\.1|IP|cert/i);

  // 域名 URL 指定解析 ip 连接：通过 SNI 与 DNS SAN 校验并收帧；错域名必拒
  const domMsgs: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const ws = createLowLatencyWs(`wss://ws.example.test:${domPort}/ws`, { ip: '127.0.0.1', ca: domCreds.cert, env: {} });
    ws.onmessage = e => { domMsgs.push(String(e.data)); ws.close(); };
    ws.onerror = e => reject(new Error(String((e as { message?: string })?.message ?? 'unexpected dom tls error')));
    ws.onclose = () => resolve();
  });
  assert.deepEqual(domMsgs, ['{"tls":"ok"}']);

  let domBadErr = '';
  await new Promise<void>(resolve => {
    const ws = createLowLatencyWs(`wss://wrong.example.test:${domPort}/ws`, { ip: '127.0.0.1', ca: domCreds.cert, env: {} });
    ws.onerror = e => { domBadErr = String((e as { message?: string })?.message ?? ''); };
    ws.onclose = () => resolve();
  });
  assert.match(domBadErr, /wrong\.example\.test|altnames|Hostname/i);
});

test('resolveHostIps：IP 字面量直返，无效域名返回空数组', { timeout: 10_000 }, async () => {
  assert.deepEqual(await resolveHostIps('127.0.0.1'), ['127.0.0.1']);
  assert.deepEqual(await resolveHostIps('nonexistent.invalid'), []);
});

test('headers 握手校验与透传、0x2 二进制单帧/分片独立拷贝、addEventListener/once 与 LowLatencyWebSocket 适配器', { timeout: 15_000 }, async t => {
  const receivedHeaders: string[] = [];
  const srv = net.createServer(conn => {
    let buf: Buffer = Buffer.alloc(0);
    conn.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const req = buf.subarray(0, end).toString('latin1');
      receivedHeaders.push(req);
      const keyMatch = /sec-websocket-key:\s*([^\r\n]+)/i.exec(req);
      if (!keyMatch) return;
      const accept = createHash('sha1').update(`${keyMatch[1]!.trim()}${WS_GUID}`).digest('base64');
      buf = Buffer.alloc(0);
      conn.write(Buffer.concat([
        Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`, 'latin1'),
        // 单帧 0x2 二进制
        encodeServerFrame(0x2, Buffer.from('{"bin":1}', 'utf8')),
        // 分片 0x2 + 0x0 二进制（中间穿插 ping）
        encodeServerFrame(0x2, Buffer.from('{"frag":', 'utf8'), { fin: false }),
        encodeServerFrame(0x9, Buffer.from('hb')),
        encodeServerFrame(0x0, Buffer.from('true}', 'utf8'), { fin: true }),
      ]));
    });
  });
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
  trackServer(t, srv);
  const port = (srv.address() as net.AddressInfo).port;

  // 1) LowLatencyWebSocket 构造器：自定义 headers 发送、binaryType 读写、once 监听与二进制 Buffer 独立拷贝隔离
  const binPayloads: Buffer[] = [];
  let openOnceCount = 0;
  let removedFired = 0;
  await new Promise<void>((resolve, reject) => {
    const ws = new LowLatencyWebSocket(`ws://127.0.0.1:${port}/perp`, {
      headers: { Origin: 'https://app.lighter.xyz', 'X-Custom-Token': 'abc-123' },
    });
    ws.binaryType = 'arraybuffer';
    assert.equal(ws.binaryType, 'arraybuffer');
    const removedHandler = () => { removedFired++; };
    ws.addEventListener('open', removedHandler);
    ws.removeEventListener('open', removedHandler);
    ws.addEventListener('open', () => { openOnceCount++; }, { once: true });
    ws.addEventListener('message', ev => {
      assert.ok(Buffer.isBuffer(ev.data));
      const copyRef = ev.data as Buffer;
      binPayloads.push(Buffer.from(copyRef));
      // 原地篡改收到的 Buffer，验证不会污染同连接后续帧解码缓冲区
      copyRef.fill(0x78);
      if (binPayloads.length === 2) ws.close();
    });
    ws.addEventListener('error', ev => reject(new Error(ev.message ?? 'unexpected ws error')));
    ws.addEventListener('close', () => resolve());
  });
  assert.equal(openOnceCount, 1);
  assert.equal(removedFired, 0);
  assert.deepEqual(binPayloads.map(b => b.toString('utf8')), ['{"bin":1}', '{"frag":true}']);
  assert.equal(receivedHeaders.length, 1);
  assert.match(receivedHeaders[0]!, /Origin: https:\/\/app\.lighter\.xyz\r\n/);
  assert.match(receivedHeaders[0]!, /X-Custom-Token: abc-123(?:\r\n|$)/);

  // 2) 代理环境下自定义 headers 原样透传至 fallback
  let fallbackUrl = '';
  let fallbackHeaders: Readonly<Record<string, string>> | undefined;
  createLowLatencyWs('wss://example.com/ws', {
    env: { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:8080' },
    headers: { Origin: 'https://app.lighter.xyz' },
    fallback: (u, hdrs) => {
      fallbackUrl = u;
      fallbackHeaders = hdrs;
      return { readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} };
    },
  });
  assert.equal(fallbackUrl, 'wss://example.com/ws');
  assert.deepEqual(fallbackHeaders, { Origin: 'https://app.lighter.xyz' });

  // 3) CRLF / NUL / 非法头名 / 保留 WS 握手头必须在建连前通过微任务触发 error + close，不得向服务端发连接
  const beforeCount = receivedHeaders.length;
  const badHeadersList: Record<string, string>[] = [
    { 'X-Inject': 'ok\r\nEvil: 1' },
    { 'X-Null': 'bad\0val' },
    { 'Bad Name': '1' },
    { Host: 'evil.example.com' },
    { 'Sec-WebSocket-Key': 'override' },
    { 'Sec-WebSocket-Extensions': 'permessage-deflate' },
  ];
  for (const badHeaders of badHeadersList) {
    let errMsg = '';
    let closeCount = 0;
    await new Promise<void>(resolve => {
      const ws = createLowLatencyWs(`ws://127.0.0.1:${port}/reject`, { env: {}, headers: badHeaders });
      ws.onerror = ev => { errMsg = String((ev as { message?: string })?.message ?? ''); };
      ws.onclose = () => { closeCount++; resolve(); };
    });
    assert.ok(errMsg.length > 0, `expected error for ${JSON.stringify(badHeaders)}`);
    assert.equal(closeCount, 1);
  }
  assert.equal(receivedHeaders.length, beforeCount, '非法或保留请求头不得触达服务端套接字');
});

test('游标接收缓冲区与预填充掩码池：高频多帧 (>260 帧) 与超大分片帧零丢包且自动回收大缓冲', async () => {
  const receivedByServer: string[] = [];
  const server = net.createServer(socket => {
    socket.once('data', req => {
      const text = req.toString('latin1');
      const keyMatch = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(text);
      const accept = createHash('sha1').update(`${keyMatch![1]!.trim()}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'));

      // 分 40 个微小 TCP 分片发送一帧 90KB 文本消息，验证游标扩容与完成后缩容
      const bigPayload = Buffer.from('A'.repeat(90_000), 'utf8');
      const hdr = Buffer.alloc(10);
      hdr[0] = 0x81;
      hdr[1] = 127;
      hdr.writeUInt32BE(0, 2);
      hdr.writeUInt32BE(bigPayload.length, 6);
      const fullFrame = Buffer.concat([hdr, bigPayload]);
      for (let off = 0; off < fullFrame.length; off += 2300) {
        socket.write(fullFrame.subarray(off, Math.min(fullFrame.length, off + 2300)));
      }

      let buf = Buffer.alloc(0);
      socket.on('data', chunk => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 6) {
          const len = buf[1]! & 0x7f;
          if (buf.length < 6 + len) break;
          const mask = buf.subarray(2, 6);
          const body = Buffer.alloc(len);
          for (let i = 0; i < len; i++) body[i] = buf[6 + i]! ^ mask[i & 3]!;
          receivedByServer.push(body.toString('utf8'));
          buf = buf.subarray(6 + len);
          if (receivedByServer.length === 265) {
            const pong = Buffer.from([0x81, 0x04, ...Buffer.from('done')]);
            socket.write(pong);
          }
        }
      });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  try {
    const messages: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws = createLowLatencyWs(`ws://127.0.0.1:${port}/stream`, { env: {} });
      ws.onerror = err => reject(new Error(String((err as { message?: string })?.message ?? 'ws error')));
      ws.onopen = () => {
        for (let i = 0; i < 265; i++) ws.send(`m-${i}`);
      };
      ws.onmessage = ev => {
        messages.push(String(ev.data));
        if (messages.length === 2) {
          ws.close();
          resolve();
        }
      };
    });
    assert.equal(messages[0]?.length, 90_000);
    assert.equal(messages[1], 'done');
    assert.equal(receivedByServer.length, 265, '跨 256 帧掩码池续填边界全部解码正确');
    assert.equal(receivedByServer[0], 'm-0');
    assert.equal(receivedByServer[264], 'm-264');
  } finally {
    server.close();
  }
});

test('P1-10 低延迟 WS：对端 TCP 半关闭（FIN / !writable）窗口调用 send() 绝不同步抛错且安全收口 CLOSED', { timeout: 10_000 }, async t => {
  let serverConn: net.Socket | null = null;
  const server = net.createServer(conn => {
    serverConn = conn;
    let buf = Buffer.alloc(0);
    conn.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const req = buf.subarray(0, end).toString('latin1');
      const keyMatch = /sec-websocket-key:\s*([^\r\n]+)/i.exec(req);
      const accept = createHash('sha1').update(`${keyMatch![1]!.trim()}${WS_GUID}`).digest('base64');
      conn.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`, 'latin1');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  trackServer(t, server);
  const port = (server.address() as net.AddressInfo).port;

  let opened!: () => void;
  const openDone = new Promise<void>(resolve => { opened = resolve; });
  let closed = 0;
  const ws = createLowLatencyWs(`ws://127.0.0.1:${port}/halfclose`, { env: {} });
  ws.onopen = () => { opened(); };
  ws.onclose = () => { closed++; };
  await openDone;
  assert.equal(ws.readyState, 1);

  // 对端发送 TCP FIN（半关闭），随后在微任务/定时器窗口连续调用 ws.send() 模拟心跳：绝不得同步抛出未捕异常
  serverConn!.end();
  for (let i = 0; i < 5; i++) {
    assert.doesNotThrow(() => ws.send(`heartbeat-${i}`), `半关闭窗口第 ${i} 次 send 不可同步抛错`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await waitUntil(() => closed >= 1 && ws.readyState === 3);
  assert.equal(closed, 1);
  assert.equal(ws.readyState, 3);
  assert.doesNotThrow(() => ws.send('after-halfclose'));
});

test('P2-22 低延迟 WS：允许合法少量 0 字节续传帧，超限连续空续传帧与过量分片帧必须立即报错断连', { timeout: 10_000 }, async t => {
  const modeRef = { mode: 'valid' as 'valid' | 'empty_flood' | 'frag_flood' };
  const server = net.createServer(conn => {
    let buf: Buffer = Buffer.alloc(0);
    conn.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const req = buf.subarray(0, end).toString('latin1');
      const keyMatch = /sec-websocket-key:\s*([^\r\n]+)/i.exec(req);
      if (!keyMatch) return;
      buf = Buffer.alloc(0);
      const accept = createHash('sha1').update(`${keyMatch[1]!.trim()}${WS_GUID}`).digest('base64');
      const resp = Buffer.from(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        'latin1',
      );
      if (modeRef.mode === 'valid') {
        const parts = [
          resp,
          encodeServerFrame(0x1, Buffer.from('{"ok":'), { fin: false }),
          encodeServerFrame(0x0, Buffer.alloc(0), { fin: false }),
          encodeServerFrame(0x0, Buffer.from('true}'), { fin: false }),
          encodeServerFrame(0x0, Buffer.alloc(0), { fin: true }),
        ];
        conn.write(Buffer.concat(parts));
      } else if (modeRef.mode === 'empty_flood') {
        const parts: Buffer[] = [resp, encodeServerFrame(0x1, Buffer.alloc(0), { fin: false })];
        for (let i = 0; i < 33; i++) parts.push(encodeServerFrame(0x0, Buffer.alloc(0), { fin: false }));
        parts.push(encodeServerFrame(0x0, Buffer.from('never'), { fin: true }));
        conn.write(Buffer.concat(parts));
      } else {
        const parts: Buffer[] = [resp, encodeServerFrame(0x1, Buffer.from('a'), { fin: false })];
        for (let i = 0; i < 4096; i++) parts.push(encodeServerFrame(0x0, Buffer.from('b'), { fin: false }));
        parts.push(encodeServerFrame(0x0, Buffer.from('c'), { fin: true }));
        conn.write(Buffer.concat(parts));
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  trackServer(t, server);
  const port = (server.address() as net.AddressInfo).port;

  // 1) 合法的少量 0 字节续传帧（含末尾 fin=1 空帧）正常重组投递
  modeRef.mode = 'valid';
  const delivered: string[] = [];
  let validErr = 0;
  await new Promise<void>((resolve, reject) => {
    const ws = createLowLatencyWs(`ws://127.0.0.1:${port}/frag`, { env: {} });
    ws.onerror = err => { validErr++; reject(new Error(String((err as { message?: string })?.message ?? 'err'))); };
    ws.onmessage = ev => {
      delivered.push(String(ev.data));
      ws.close();
    };
    ws.onclose = () => resolve();
  });
  assert.equal(validErr, 0);
  assert.deepEqual(delivered, ['{"ok":true}']);

  // 2) 超过 32 个连续 0 字节续传帧立即拒绝并断连，不投递消息
  modeRef.mode = 'empty_flood';
  let emptyErrMsg = '';
  let emptyErrCount = 0;
  let emptyCloseCount = 0;
  let emptyMsgCount = 0;
  await new Promise<void>(resolve => {
    const ws = createLowLatencyWs(`ws://127.0.0.1:${port}/empty-flood`, { env: {} });
    ws.onmessage = () => { emptyMsgCount++; };
    ws.onerror = err => { emptyErrCount++; emptyErrMsg = String((err as { message?: string })?.message ?? ''); };
    ws.onclose = () => { emptyCloseCount++; resolve(); };
  });
  assert.equal(emptyMsgCount, 0);
  assert.equal(emptyErrCount, 1);
  assert.equal(emptyCloseCount, 1);
  assert.match(emptyErrMsg, /连续空续传帧数超限/);

  // 3) 超过 4096 帧的非空分片消息立即拒绝并断连，不投递消息
  modeRef.mode = 'frag_flood';
  let fragErrMsg = '';
  let fragErrCount = 0;
  let fragCloseCount = 0;
  let fragMsgCount = 0;
  await new Promise<void>(resolve => {
    const ws = createLowLatencyWs(`ws://127.0.0.1:${port}/frag-flood`, { env: {} });
    ws.onmessage = () => { fragMsgCount++; };
    ws.onerror = err => { fragErrCount++; fragErrMsg = String((err as { message?: string })?.message ?? ''); };
    ws.onclose = () => { fragCloseCount++; resolve(); };
  });
  assert.equal(fragMsgCount, 0);
  assert.equal(fragErrCount, 1);
  assert.equal(fragCloseCount, 1);
  assert.match(fragErrMsg, /分片帧数超限/);
});
