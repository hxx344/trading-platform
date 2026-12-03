import assert from 'node:assert/strict';
import test from 'node:test';
import { bindModuleCapabilities, bindOwnedModuleCapabilities, isModuleCallback, type CapabilityDeclaration } from '../src/module-capabilities.ts';

const checks = { call: isModuleCallback, stream: isModuleCallback, close: isModuleCallback };
const call = () => '公开读';
const close = () => {};

test('模块能力按实际绑定验证必需、可选和缺省能力', () => {
  const declaration = { call: 'required', close: 'optional' } as const;
  const bindings = { call, close, stream: undefined };
  assert.equal(bindModuleCapabilities('market.books', checks, declaration, bindings), bindings);
  assert.equal(bindModuleCapabilities('market.books', checks, declaration, { call }).call(), '公开读');
  assert.throws(() => bindModuleCapabilities('market.books', checks, declaration, { close }), /缺少必需能力：call/);
  assert.throws(() => bindModuleCapabilities('market.books', checks, declaration, { call, stream: call }), /绑定了未声明的能力：stream/);
  assert.throws(() => bindModuleCapabilities('market.books', checks, { call: 'absent' }, { call }), /绑定了未声明的能力：call/);
});

test('模块能力拒绝传错的值以及未知声明和绑定', () => {
  assert.throws(() => bindModuleCapabilities('market.books', checks, { call: 'required' }, { call: true }), /能力绑定无效：call/);
  const unknown = { call: 'required', trade: 'optional' } as CapabilityDeclaration<keyof typeof checks>;
  assert.throws(() => bindModuleCapabilities('market.books', checks, unknown, { call }), /声明了未知能力：trade/);
  assert.throws(() => bindModuleCapabilities('market.books', checks, { call: 'required' }, { call, trade: undefined }), /绑定了未知能力：trade/);
  const inherited = Object.create({ call });
  assert.throws(() => bindModuleCapabilities('market.books', checks, { call: 'required' }, inherited), /能力绑定无效：call/);
  const hidden = Object.defineProperty({}, 'call', { value: undefined });
  assert.throws(() => bindModuleCapabilities('market.books', checks, hidden, { call }), /声明了未知能力：call/);
});

test('同形状的模块能力只能绑定到声明的宿主', () => {
  const declaration = { owner: 'market', capabilities: { call: 'required' } } as const;
  const bindings = { call };
  assert.equal(bindOwnedModuleCapabilities('market', 'books', checks, declaration, bindings), bindings);
  for (const host of ['executor', 'dex'] as const) {
    assert.throws(() => bindOwnedModuleCapabilities(host, 'books', checks, declaration, bindings),
      new RegExp('books 归属 market，不能装配到 ' + host));
  }
});
