import { nearestBarrels, quantityForBarrels } from '../barrels.ts';
import { reject, VENUE_NAMES } from '../contracts.ts';
import { cmp, isMultiple, isZero, min, mul, units } from '../decimal.ts';
import { splitExposureBatches, type PairExecutionPolicy } from '../legs/pair-policy.ts';
import { needsFullLead } from './execution-price.ts';
import { timedOpenCap } from './timed.ts';

export const nativePairPolicy: PairExecutionPolicy = {
  // Both legs use the same physical grid in the contract's base asset.
  exposure: { unit: symbol => symbol.slice(0, -4) },
  quoteQuantity: intent => intent.native?.quantity,
  size(intent, [lead, hedge]) {
    const ticket = intent.native ?? reject('native_ticket', '原生跨所需要有效的交易意图', 500);
    if ((lead.instrument.assetClass ?? 'crypto') !== (hedge.instrument.assetClass ?? 'crypto')) {
      reject('asset_class_mismatch', '两腿合约资产类别不一致（加密与股票/ETF 不可跨类配对），禁止下单', 409);
    }
    const leadQuantity = quantityForBarrels(ticket.quantity, lead.instrument);
    const hedgeQuantity = quantityForBarrels(ticket.quantity, hedge.instrument);
    if (leadQuantity !== null && hedgeQuantity !== null) return [leadQuantity, hedgeQuantity];
    const [low, high] = nearestBarrels(ticket.quantity, [lead.instrument, hedge.instrument]);
    return reject('native_step', `每腿 ${ticket.quantity} ${ticket.symbol.slice(0, -4)} 无法同时满足两所数量步长，可用相邻数量 ${low} 或 ${high}`);
  },
  checkPreview(intent, { legs, notional }) {
    const automation = intent.native?.automation;
    if (!automation) return;
    if (automation.timed) {
      const timed = automation.timed;
      if (intent.action === 'close') {
        if (legs.some(leg => cmp(mul(leg.baseline, leg.instrument.contractSize), timed.totalQuantity) < 0)) {
          reject('close_exceeds_position', '分时平仓总量超过一侧可平持仓', 409);
        }
      } else if (cmp(notional, timedOpenCap(timed, intent.native!.quantity, timed.totalQuantity)) > 0) {
        reject('native_budget', '按当前价格估算的分时总量超出每腿开仓额度', 409);
      }
      return;
    }
    if (legs.some(leg => !isZero(leg.baseline))) reject('native_position', '启动自动规则需要两腿的同方向持仓均为零', 409);
    const ladder = automation.ladder;
    const cap = ladder ? min(ladder.maxOrderUsdt, ladder.levels[0]!.targetUsdt) : automation.maxLegUsdt;
    if (cmp(notional, cap) > 0) reject('native_budget', '预览每腿名义额超过规则上限，请重新预览', 409);
    if (ladder && legs.some(leg => units(leg.quote.bid) * units(intent.native!.quantity) < units(ladder.minOrderUsdt) * units('1'))) {
      reject('native_budget', '最新盘口下每腿金额不足单笔开仓下限，请调整金额', 409);
    }
  },
  split: (legs, count) => splitExposureBatches(legs, count, legs[0].symbol.slice(0, -4), '基础币'),
  orders: {
    async checkInstrument(job, leg, reads, options) {
      const hedgeQuantity = options?.hedgeQuantity;
      const basisOnly = options?.basisOnly === true;
      const current = await reads.instrument(leg.venue, leg.symbol);
      if (!hedgeQuantity && !basisOnly && leg.nativeLead?.tif === 'fok' && !current.supportsFok) {
        reject('native_fok', '首腿已无法确认支持 FOK，未发送', 409);
      }
      if (!hedgeQuantity && !basisOnly && leg.nativeLead?.threshold !== undefined && cmp(current.tickSize, leg.instrument.tickSize) !== 0) {
        reject('native_instrument', '首腿价格步长已变化，须重新核对价差保护价', 409);
      }
      const lead = job.legs[0];
      if (!hedgeQuantity && !basisOnly && leg.index === 1 && lead.nativeLead && (lead.venue === 'binance' || lead.venue === 'bybit')) {
        if (lead.nativeLead.tif === 'ioc' && needsFullLead(lead, { ...leg, instrument: current }, job.action === 'open')) {
          reject('native_fok', '对冲门槛已变化，部分成交可能无法配平，请重新预览', 409);
        }
        if (cmp(current.minQuantity, leg.quantity) > 0 || (job.action === 'open' && cmp(current.minNotional, leg.instrument.minNotional) > 0)) {
          reject('min_notional', '对冲所最低下单要求已提高，等待重新预览', 409);
        }
      }
      const sameCatalog = current.catalogVersion === leg.instrument.catalogVersion;
      const gateMultiplierChanged = leg.venue === 'gate' && cmp(current.quantityStep, leg.instrument.quantityStep) !== 0;
      const assetClassChanged = (current.assetClass ?? 'crypto') !== (leg.instrument.assetClass ?? 'crypto');
      const leadStepChanged = !hedgeQuantity && !basisOnly && cmp(current.quantityStep, leg.instrument.quantityStep) !== 0;
      if (gateMultiplierChanged || assetClassChanged || leadStepChanged || cmp(current.contractSize, leg.instrument.contractSize) !== 0) {
        reject('native_instrument', '原生合约目录规则已变化，请重新核对', 409);
      }
      // Delayed Gate hedge only verifies the contract multiplier and identity used to convert the already-filled lead's contracts.
      if (basisOnly || sameCatalog) return;
      const quantity = hedgeQuantity ?? leg.quantity;
      const quote = job.action === 'open' && cmp(current.minNotional, leg.instrument.minNotional) > 0
        ? await reads.freshBook(leg.venue, leg.symbol) : leg.quote;
      reads.checkQuantity({ ...leg, quantity }, current, quote, job.action);
      if (!hedgeQuantity && leg.index === 0 && (leg.orderType === 'market' || leg.orderType === 'local-chase') && leg.priceBound != null && !isMultiple(leg.priceBound, current.tickSize)) {
        reject('price_step', `${VENUE_NAMES[leg.venue]} ${leg.symbol} 价格保护界限 ${leg.priceBound} 不是最新最小变动价位 ${current.tickSize} 的整数倍`, 409);
      }
    },
    checkLeadBudget(job, leg, notional, quote) {
      if (!job.nativeOpenCap) return;
      const exposure = units(leg.quantity) * units(leg.instrument.contractSize);
      if (job.nativeOpenFloor) {
        const floor = cmp(job.nativeOpenFloor, leg.instrument.minNotional) > 0 ? job.nativeOpenFloor : leg.instrument.minNotional;
        if (exposure * units(quote.bid) < units(floor) * units('1') ** 2n) {
          reject('native_budget', `发送前 ${VENUE_NAMES[leg.venue]} 名义额低于开仓下限 ${floor} U，未发送`, 409);
        }
      }
      const topEdge = leg.orderType === 'local-chase' && leg.orderSide === 'sell' && leg.chaseCeiling
        ? leg.chaseCeiling
        : cmp(leg.priceBound ?? '0', quote.ask) > 0 ? leg.priceBound! : quote.ask;
      if (cmp(notional(), job.nativeOpenCap) > 0 ||
        exposure * units(topEdge) > units(job.nativeOpenCap) * units('1') ** 2n) {
        reject('native_budget', `发送前 ${VENUE_NAMES[leg.venue]} 名义额超过每腿开仓上限 ${job.nativeOpenCap} USDT，未发送`, 409);
      }
    },
    leadEndCode: code => code === 'native_budget' ? code
      : ['quote_stale', 'quote_incomplete', 'quote_future', 'quote_window'].includes(code) ? 'native_quote'
      : ['native_rule_paused', 'deadline', 'venue_read_failed', 'quantity_range', 'min_notional', 'price_step'].includes(code) ? 'native_pre_send' : undefined,
    hedgeWaitReason: code => ['quote_stale', 'quote_incomplete', 'quote_future'].includes(code) ? '合约最小名义额的新盘口' : undefined,
  },
};
