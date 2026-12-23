import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pairKey } from '../src/crossex/pair.ts';
import { exchange } from './crossex-ws-fixture.ts';

test('ADL 独立流 WS COMMON 满成零 REST 秒结、非满成回退 REST 复核与 250ms 毫秒重连', async t => {
  // 1) WS COMMON 精确满成推送直接秒结 ADL 保护单（0 次 REST GET orders/<id> 查单）
  {
    const f = await exchange(t, undefined, { pause: async ms => { if (ms > 0 && ms <= 300) await delay(ms); } });
    await f.start({ qty: '10' });
    await f.tick();
    await f.service.pollAdl();
    const st0 = await f.state();
    await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true,
      bindingVersion: st0.bindingVersion, revision: st0.revision,
      config: { adl: true, pair: pairKey(st0.ownedPair!), positionVersion: st0.account!.positionVersion } }, 'session');
    await delay(15);
    assert.equal((await f.state()).adl?.stream, 'live');
    assert.equal(f.adlSockets.length, 1);

    const at = String(Date.now());
    const adl = { ...f.orders[0]!, attribute: 'ADL', order_id: '8801', text: '', side: 'SELL', qty: '4',
      executed_qty: '4', executed_avg_price: '9.99', state: 'FILLED', update_time: at, create_time: at };
    f.orders.push(adl);
    f.qty.GATE = '6';
    let adlBatchId = '';
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      adlBatchId = o.order_id;
      // 模拟交易所私有独立流秒推 COMMON 满成终态
      f.adlSockets[0]!.push({ channel: 'order', event: 'subscribe', payload: { ...o } });
    };
    f.push('order', adl);
    await f.service.pollAdl();
    const res = await f.tick();
    assert.equal(res.adl?.incident?.status, 'done', JSON.stringify(res.adl));
    assert.equal(res.adl?.incident?.reduced, '4');
    assert.ok(adlBatchId.length > 0);
    // 关键断言：WS 满成秒结后，对本批保护单未发起任何 REST lookup
    assert.equal(f.rest.includes('GET orders/' + adlBatchId), false, f.rest.join(','));
    assert.equal(f.rest.some(r => r.startsWith('GET orders/cx-reb-adl-')), false, f.rest.join(','));
    assert.ok(f.rest.includes('GET orders/8801'));
  }

  // 2) WS COMMON 非满成终态（部分成交 CANCELLED）严禁仅凭 WS 结清，必须立即唤醒 REST lookup 核实后继续减仓（L212）
  {
    const f = await exchange(t, undefined, { pause: async ms => { if (ms > 0 && ms <= 300) await delay(ms); } });
    await f.start({ qty: '10' });
    await f.tick();
    await f.service.pollAdl();
    const st0 = await f.state();
    await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true,
      bindingVersion: st0.bindingVersion, revision: st0.revision,
      config: { adl: true, pair: pairKey(st0.ownedPair!), positionVersion: st0.account!.positionVersion } }, 'session');
    await delay(15);

    const at = String(Date.now());
    const adl = { ...f.orders[0]!, attribute: 'ADL', order_id: '8802', text: '', side: 'SELL', qty: '4',
      executed_qty: '4', executed_avg_price: '9.99', state: 'FILLED', update_time: at, create_time: at };
    f.orders.push(adl);
    f.qty.GATE = '6';
    let firstPartialId = '';
    let batchNum = 0;
    f.flags.onIoc = o => {
      batchNum++;
      if (batchNum === 1) {
        firstPartialId = o.order_id;
        f.fill(o, '2');
        f.cancel(o);
        f.adlSockets[0]!.push({ channel: 'order', event: 'subscribe', payload: { ...o } });
      } else {
        f.fill(o, o.qty);
        f.adlSockets[0]!.push({ channel: 'order', event: 'subscribe', payload: { ...o } });
      }
    };
    f.push('order', adl);
    await f.service.pollAdl();
    await f.tick();
    for (let i = 0; i < 6 && (await f.state()).adl?.incident?.status !== 'done'; i++) {
      await delay(60);
      await f.tick();
    }
    const res = await f.state();
    assert.equal(res.adl?.incident?.status, 'done', JSON.stringify(res.adl));
    assert.equal(res.adl?.incident?.reduced, '4');
    assert.ok(firstPartialId.length > 0);
    // 第 1 批非满成终态必须回退 REST lookup 核实
    assert.equal(f.rest.includes('GET orders/' + firstPartialId), true, f.rest.join(','));
  }

  // 3) WS COMMON 对抗帧全部禁止直结，必须回退 REST lookup 核实（P0-2 / L212）：
  //    a) 含 error/label 或 position_mode 污点帧；b) 未来时间戳帧；c) 先 FILLED 后 PARTIALLY_FILLED 倒退帧；
  //    d) 双 FILLED 均价矛盾帧；e) 缓冲溢出 (>8 帧)；f) text='' 回落 client_order_id 正常满成秒结（P2-3）
  for (const kind of ['dirty-label', 'future-time', 'regress-after-fill', 'avg-conflict', 'overflow', 'empty-text-ok'] as const) {
    const f = await exchange(t, undefined, { pause: async ms => { if (ms > 0 && ms <= 300) await delay(ms); } });
    await f.start({ qty: '10' });
    await f.tick();
    await f.service.pollAdl();
    const st0 = await f.state();
    await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true,
      bindingVersion: st0.bindingVersion, revision: st0.revision,
      config: { adl: true, pair: pairKey(st0.ownedPair!), positionVersion: st0.account!.positionVersion } }, 'session');
    await delay(15);

    const at = String(Date.now());
    const adl = { ...f.orders[0]!, attribute: 'ADL', order_id: '8810', text: '', side: 'SELL', qty: '4',
      executed_qty: '4', executed_avg_price: '9.99', state: 'FILLED', update_time: at, create_time: at };
    f.orders.push(adl);
    f.qty.GATE = '6';
    let adlBatchId = '';
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      adlBatchId = o.order_id;
      const sock = f.adlSockets[0]!;
      const pushRow = (payload: Record<string, unknown>) =>
        sock.push({ channel: 'order', event: 'subscribe', payload });
      if (kind === 'dirty-label') {
        pushRow({ ...o, label: 'WS_WARN' });
      } else if (kind === 'future-time') {
        pushRow({ ...o, update_time: String(Date.now() + 5000) });
      } else if (kind === 'regress-after-fill') {
        const t0 = Number(o.update_time);
        pushRow({ ...o, update_time: String(t0) });
        pushRow({ ...o, state: 'PARTIALLY_FILLED', executed_qty: '2', update_time: String(t0 + 50) });
      } else if (kind === 'avg-conflict') {
        pushRow({ ...o, executed_avg_price: '10.00' });
        pushRow({ ...o, executed_avg_price: '10.02' });
      } else if (kind === 'overflow') {
        for (let i = 0; i < 9; i++) {
          pushRow({ ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(Number(o.update_time) - 10 + i) });
        }
        pushRow({ ...o });
      } else {
        // text='' 时通过 client_order_id 匹配并正常 WS 秒结
        pushRow({ ...o, text: '', client_order_id: o.text });
      }
    };
    f.push('order', adl);
    await f.service.pollAdl();
    const res = await f.tick();
    assert.equal(res.adl?.incident?.status, 'done', kind + ': ' + JSON.stringify(res.adl));
    assert.equal(res.adl?.incident?.reduced, '4', kind);
    assert.ok(adlBatchId.length > 0, kind);
    const usedRestLookup = f.rest.includes('GET orders/' + adlBatchId);
    if (kind === 'empty-text-ok') {
      assert.equal(usedRestLookup, false, 'text="" 回落 client_order_id 应支持 WS 满成秒结: ' + f.rest.join(','));
    } else {
      assert.equal(usedRestLookup, true, kind + ' 必须拒绝 WS 直结并回退 REST lookup: ' + f.rest.join(','));
    }
  }

  // 3b) 跨查单轮次与跨 tick 粘性禁用 WS 直结（R2 P1-1）：首轮遇到污点/溢出/非满成 CANCELLED 帧，
  //     即使首查（或首 tick 全部 4 次）REST 返回 OPEN 且随后到达干净 WS FILLED 帧，也绝不得绕过 REST 直结
  for (const kind of ['dirty-label', 'overflow', 'cancelled', 'cross-tick-dirty'] as const) {
    const f = await exchange(t, undefined, { pause: async ms => { if (ms > 0 && ms <= 300) await delay(ms); } });
    await f.start({ qty: '10' });
    await f.tick();
    await f.service.pollAdl();
    const st0 = await f.state();
    await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true,
      bindingVersion: st0.bindingVersion, revision: st0.revision,
      config: { adl: true, pair: pairKey(st0.ownedPair!), positionVersion: st0.account!.positionVersion } }, 'session');
    await delay(15);

    const at = String(Date.now());
    const adl = { ...f.orders[0]!, attribute: 'ADL', order_id: '8820', text: '', side: 'SELL', qty: '4',
      executed_qty: '4', executed_avg_price: '9.99', state: 'FILLED', update_time: at, create_time: at };
    f.orders.push(adl);
    f.qty.GATE = '6';
    const lagCount = kind === 'cross-tick-dirty' ? 4 : 1;
    let adlBatchId = '';
    let lookups = 0;
    let cleanPushed = false;
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      adlBatchId = o.order_id;
      const sock = f.adlSockets[0]!;
      const pushRow = (payload: Record<string, unknown>) =>
        sock.push({ channel: 'order', event: 'subscribe', payload });
      if (kind === 'dirty-label' || kind === 'cross-tick-dirty') {
        pushRow({ ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', label: 'WS_WARN' });
      } else if (kind === 'overflow') {
        for (let i = 0; i < 9; i++) {
          pushRow({ ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(Number(o.update_time) - 10 + i) });
        }
      } else {
        pushRow({ ...o, state: 'CANCELLED', executed_qty: '0', executed_avg_price: '0' });
      }
      f.hooks.lookupReply = current => {
        if (current.order_id !== adlBatchId) return current;
        lookups++;
        if (lookups <= lagCount) {
          if (lookups === lagCount && !cleanPushed) {
            cleanPushed = true;
            // 首查（或首 tick 末查）返回 OPEN 后再推一条干净 WS FILLED 帧，验证不会绕过下次 REST 核清
            const cleanFilled = { ...current, update_time: String(Number(current.update_time) + 5) };
            setImmediate(() => pushRow(cleanFilled));
          }
          return { ...current, state: 'OPEN', executed_qty: '0', executed_avg_price: '0' };
        }
        return current;
      };
    };
    f.push('order', adl);
    await f.service.pollAdl();
    let res = await f.tick();
    if (kind === 'cross-tick-dirty') {
      assert.equal(f.ledger().rebalance?.pending?.wsUnsafe, true, '首 tick 未结清时 wsUnsafe 必须持久化落盘');
      assert.equal(lookups, 4);
      res = await f.tick();
    }
    assert.equal(res.adl?.incident?.status, 'done', kind + ': ' + JSON.stringify(res.adl));
    assert.equal(res.adl?.incident?.reduced, '4', kind);
    assert.equal(lookups, lagCount + 1, kind + ' 必须经由第 ' + (lagCount + 1) + ' 次 REST lookup 核清，禁止被后续干净 WS 帧直结');
  }

  // 3c) 跨断线重连不安全记忆、发单后断线与建连时间 connectedAt 门禁（延迟 ACK 真实覆盖首 tick 首次 inspectWsPush）：
  //     a) disconnect-after-dirty：未消费污点帧后立即断线，ACK 返回前完成重连并推干净 FILLED，首 tick 必走 REST；
  //     b) disconnect-no-frame：发单后无帧静默断线，ACK 返回前重连并推干净 FILLED，首 tick 必走 REST；
  //     c) backoff-send-then-reconnect：断线退避期内发单（lastLostAt < sentAt 且 unsafeTexts 为空），ACK 前完成重连并推干净 FILLED，
  //        仅凭 connectedAt >= sentAt 门禁在首 tick 拒绝 WS 秒结并走 REST；
  //     d) disconnect-before-send-ok：发单前完成断线重连后新发单正常满成仍可零 REST 秒结（无误伤）
  for (const mode of ['disconnect-after-dirty', 'disconnect-no-frame', 'backoff-send-then-reconnect', 'disconnect-before-send-ok'] as const) {
    const f = await exchange(t, undefined, { pause: async ms => { if (ms > 0 && ms <= 300) await delay(ms); } });
    await f.start({ qty: '10' });
    await f.tick();
    await f.service.pollAdl();
    const st0 = await f.state();
    await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true,
      bindingVersion: st0.bindingVersion, revision: st0.revision,
      config: { adl: true, pair: pairKey(st0.ownedPair!), positionVersion: st0.account!.positionVersion } }, 'session');
    await delay(15);

    if (mode === 'disconnect-before-send-ok') {
      f.adlSockets[0]!.close(1006);
      await delay(400);
      assert.equal(f.adlSockets.length >= 2, true);
    }

    const at = String(Date.now());
    const adl = { ...f.orders[0]!, attribute: 'ADL', order_id: '8830', text: '', side: 'SELL', qty: '4',
      executed_qty: '4', executed_avg_price: '9.99', state: 'FILLED', update_time: at, create_time: at };
    f.orders.push(adl);
    f.qty.GATE = '6';
    let adlBatchId = '';
    f.flags.onIoc = async o => {
      f.fill(o, o.qty);
      adlBatchId = o.order_id;
      const sock = f.adlSockets.at(-1)!;
      if (mode === 'disconnect-before-send-ok') {
        sock.push({ channel: 'order', event: 'subscribe', payload: { ...o } });
        return;
      }
      if (mode === 'backoff-send-then-reconnect') {
        // 确认发单落盘 sentAt 时 WS 仍在断线退避期内（尚未建连），等待 250ms 重连完成后推干净 FILLED 帧再返回 ACK
        assert.equal(f.adlSockets.length, 1, '发单时尚应在断线退避期内');
        await delay(250);
        assert.equal(f.adlSockets.length >= 2, true, 'ACK 返回前应已完成重连');
        f.adlSockets.at(-1)!.push({ channel: 'order', event: 'subscribe', payload: { ...o, update_time: String(Number(o.update_time) + 5) } });
        return;
      }
      if (mode === 'disconnect-after-dirty') {
        sock.push({ channel: 'order', event: 'subscribe', payload: { ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', label: 'WS_WARN' } });
      }
      // 在 POST orders 返回 ACK（首次进入 resolvePendingRebalance）前完成断线与 250ms 重连并推干净 FILLED 帧，
      // 此时 initial.wsUnsafe === undefined 且 live() === true，直接命中 adl-stream 的 unsafeTexts/lastLostAt/connectedAt 门禁
      sock.close(1006);
      await delay(380);
      assert.equal(f.adlSockets.length >= 2, true, mode + ' 在 ACK 返回前应完成 250ms 自动重连');
      f.adlSockets.at(-1)!.push({ channel: 'order', event: 'subscribe', payload: { ...o, update_time: String(Number(o.update_time) + 5) } });
    };
    f.push('order', adl);
    await f.service.pollAdl();
    if (mode === 'backoff-send-then-reconnect') {
      // 在首 tick 双读（约 160ms）前断线，确保 lastLostAt < sentAt < connectedAt
      f.adlSockets[0]!.close(1006);
    }
    const res = await f.tick();
    assert.equal(res.adl?.incident?.status, 'done', mode + ': ' + JSON.stringify(res.adl));
    assert.equal(res.adl?.incident?.reduced, '4', mode);
    assert.ok(adlBatchId.length > 0, mode);
    const usedRestLookup = f.rest.includes('GET orders/' + adlBatchId);
    if (mode === 'disconnect-before-send-ok') {
      assert.equal(usedRestLookup, false, '发单前断线重连后新单应支持 WS 零 REST 秒结: ' + f.rest.join(','));
    } else {
      assert.equal(usedRestLookup, true, mode + ' 首 tick 必须拒绝重连后的干净 WS FILLED 帧并走 REST lookup: ' + f.rest.join(','));
    }
  }

  // 4) 独立 WS 断线后 250ms 毫秒级自动重连（无需等待旧版 3000ms），并保持 read-only 订阅
  {
    const f = await exchange(t);
    await f.start({ qty: '10' });
    await f.tick();
    await f.service.pollAdl();
    const st0 = await f.state();
    await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true,
      bindingVersion: st0.bindingVersion, revision: st0.revision,
      config: { adl: true, pair: pairKey(st0.ownedPair!), positionVersion: st0.account!.positionVersion } }, 'session');
    await delay(15);
    assert.equal(f.adlSockets.length, 1);
    assert.equal((await f.state()).adl?.stream, 'live');
    f.adlSockets[0]!.close(1006);
    assert.equal((await f.state()).adl?.stream, 'fallback');
    // 250ms 阶梯首跳 + 余量（远快于旧版 3000ms）
    await delay(400);
    assert.equal(f.adlSockets.length, 2);
    assert.equal((await f.state()).adl?.stream, 'live');
  }
});
