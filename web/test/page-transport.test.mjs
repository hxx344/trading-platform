import assert from 'node:assert/strict';
import test from 'node:test';
import { insecurePage, isLoopbackHost, isTailscaleHost } from '../src/page-transport.ts';

test('page-transport：https、本机回环与 Tailscale 地址不提示明文 HTTP 风险', () => {
  for (const location of [
    { protocol: 'https:', hostname: '203.0.113.7' },
    { protocol: 'HTTPS:', hostname: 'tp.example' },
    { protocol: 'http:', hostname: 'localhost' },
    { protocol: 'http:', hostname: 'LOCALHOST' },
    { protocol: 'http:', hostname: 'localhost.' },
    { protocol: 'http:', hostname: '127.0.0.1' },
    { protocol: 'http:', hostname: '127.0.0.2' },
    { protocol: 'http:', hostname: '127.255.255.254' },
    { protocol: 'http:', hostname: '[::1]' },
    { protocol: 'http:', hostname: '::1' },
    { protocol: 'http:', hostname: '[0:0:0:0:0:0:0:1]' },
    { protocol: 'http:', hostname: '100.64.0.0' },
    { protocol: 'http:', hostname: '100.64.0.1' },
    { protocol: 'http:', hostname: '100.100.100.100' },
    { protocol: 'http:', hostname: '100.127.255.255' },
    { protocol: 'http:', hostname: '[fd7a:115c:a1e0::1]' },
    { protocol: 'http:', hostname: '[FD7A:115C:A1E0::1]' },
    { protocol: 'http:', hostname: '[fd7a:115c:a1e0:ab12:4843:cd96:6251:1234]' },
    { protocol: 'http:', hostname: '[fd7a:115c:a1e0::]' },
    { protocol: 'http:', hostname: 'fd7a:115c:a1e0::42' },
    { protocol: 'http:', hostname: 'trading-box.tail1a2b3c.ts.net' },
    { protocol: 'http:', hostname: 'trading-box.tail1a2b3c.ts.net.' },
    { protocol: 'http:', hostname: 'SUB.Node-01.Tail9a8b.TS.NET' },
    { protocol: 'http:', hostname: 'box.ts.net' },
  ]) {
    assert.equal(insecurePage(location), false, `${location.protocol}//${location.hostname} 应视为安全通道`);
  }

  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('100.64.0.1'), false);
  assert.equal(isTailscaleHost('100.64.0.1'), true);
  assert.equal(isTailscaleHost('[fd7a:115c:a1e0::1]'), true);
  assert.equal(isTailscaleHost('node.tail1234.ts.net'), true);
  assert.equal(isTailscaleHost('127.0.0.1'), false);
});

test('page-transport：普通内网、公网、网段边界外及畸形/伪造主机名继续提示明文 HTTP 风险', () => {
  for (const hostname of [
    '',
    '   ',
    '203.0.113.7',
    '10.0.0.5',
    '192.168.1.10',
    '172.16.0.1',
    '100.63.255.255',
    '100.128.0.0',
    '100.64.0.256',
    '100.064.0.1',
    '127.0.0.256',
    '127.0.0.01',
    '100.64.0.1.evil.com',
    '100.64.0.1:4720',
    'localhost.evil.com',
    '[fd7a:115c:a1e1::1]',
    '[fe80::1]',
    '[::]',
    '[::2]',
    '[fd7a:115c:a1e0::1',
    'fd7a:115c:a1e0::1]',
    '[[::1]]',
    '[fd7a:115c:a1e0::1::2]',
    '[fd7a:115c:a1e0:::1]',
    '[fd7a:115c:a1e0:1:2:3:4::5]',
    '[fd7a:115c:a1e0:1:2:3:4:5:6]',
    '[:fd7a:115c:a1e0::1]',
    '[fd7a:115c:a1e0::1:]',
    '[::ffff:127.0.0.1]',
    '[::ffff:100.64.0.1]',
    '[::ffff:6440:1]',
    '[fd7a:115c:a1e0::1%25utun0]',
    `${'a'.repeat(64)}.tail1234.ts.net`,
    `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.ts.net`,
    'ts.net',
    '.ts.net',
    'node..ts.net',
    '-bad.tail1234.ts.net',
    'bad-.tail1234.ts.net',
    'evilts.net',
    'node.tail1234.ts.net.evil.com',
    'node.tail1234.ts.net..',
  ]) {
    assert.equal(insecurePage({ protocol: 'http:', hostname }), true, `http://${hostname} 必须继续提示明文 HTTP 风险`);
  }
  assert.equal(insecurePage({ protocol: 'HTTP:', hostname: '203.0.113.7' }), true, '大写 HTTP: 协议同样触发提醒');
});
