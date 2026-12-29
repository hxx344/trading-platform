import { isRecord } from '../live/http.ts';

// Exchange diagnostics can echo request data. Project just the trading vocabulary,
// prices and error codes. Never copy the whole payload or use text as execution evidence.
const words = new Set((
  'a an the this that in at for of on by with without to or and as from after under within before ' +
  'is are be been being has have had do does did not no cannot can can’t can\'t must will would could should ' +
  'it its your you than due while was reach reached required please use try again later too many more less ' +
  'order orders order\'s new open opening opened close closing cancel cancelled canceled expired execution executed ' +
  'execute rejected reject rejection failed failure allowed allow disabled forbidden denied unavailable ' +
  'post post-only only maker taker take immediately match matched matching filled fill fully liquidity ' +
  'book history recorded counter counterparty\'s bbo best ask bid buy sell side long short direction ' +
  'reduce reduce-only reduceonly position positions hedge mode isolated cross margin insufficient available ' +
  'balance funds collateral cost enough risk exposure maintenance leverage exceeded exceed exceeds maximum ' +
  'minimum max min highest lowest above below lower higher greater smaller larger size qty quantity amount notional value ' +
  'meet include including unless choose place placing upon submission oracle asset total current pending ' +
  'price prices limit limits range protection mark deviation-rate filter percent_price tick step lot precision ' +
  'invalid valid request parameter support supported type tif timeinforce gtc ioc fok poc rpi gtx market ' +
  'symbol instrument contract exchange trading trade permission permissions restricted blocked account ' +
  'accept accepted accepts enabled halted breached breach self prevent prevention condition trigger stop ' +
  'triggered stop-loss reduce_only min_notional tick_size step_size limit_maker filter failure filters ' +
  'set defined too high low small large increase decrease less locked service operation action requested ' +
  'rate throttled temporarily temporary network upgrade error internal server timeout overload unknown reason ' +
  'usd usdt usdc ec_postonlywilltakeliquidity iocwouldnotexecute marketispostonly'
).split(' '));
const chinese = /委托|订单|下单|挂单|买入|卖出|买|卖|最优|对手价|价格|价|超出|超过|限制|最低|最高|上限|下限|数量|金额|名义|精度|步长|不符合|不足|不支持|仅支持|不可用|拒绝|失败|触发|风控|风险|限额|保证金|可用|余额|资金|账户|交易|合约|杠杆|模式|方向|仓位|持仓|平仓|开仓|只减仓|立即|成交|会|无法|当前|暂时|系统|繁忙|请|稍后|重试|权限|无|的|为|已|被|不能|不|允许|高于|低于|小于|大于/gu;
const hidden = '交易所返回的原因无法安全显示';
const sensitive = /key|secret|sign|pass(?:word|phrase)|bearer|token|cookie|authorization|\buid|user[_ -]?id|otp|pin\b|verification|authenticator|密钥|签名|令牌|密码|验证码|口令/iu;
export const MISSING_REASON = '交易所未提供拒单原因';
// Only numbers following a trading unit or field can be echoed inside free text.
// Codes in the dedicated exchange code field are handled separately.
const valuePrefix = /(?:\b(?:price|bbo|bid|ask|qty|quantity|amount|limit|size|value|notional|minimum|maximum|tick|step|leverage|margin)|价格|买价|卖价|数量|金额|限额|上限|下限|步长|杠杆|保证金)(?:\s+(?:is|was|of|at|must be|cannot be|can't be|greater|less|lower|higher|smaller|larger|than|no|not|below|above)){0,6}[\s:：$（(]*$/iu;
const bareCode = /^(?:-[1-5]\d{3}|5\d{4}|1[01]\d{4})$/;

export function diagnosticLabel(value: unknown) {
  return typeof value === 'string' && value.length <= 64 && /^[A-Z]+(?:_[A-Z]+){1,7}$/.test(value) &&
    !sensitive.test(value) ? value : undefined;
}

function safeMessage(value: string) {
  if (value.length > 320 || sensitive.test(value) || /[\p{Cc}\p{Cf}<>{}@=\\]|:\/\/|\d+\.\d+\.\d+/u.test(value) ||
      /(?:user|account|wallet|address|client|(?:^|\W)id|账户|地址|账号|编号)[\s_:#-]*(?:id[\s_:#-]*)?\d/i.test(value)) return;
  let seen = 0, masked = false;
  const projected = value.replace(/[a-z0-9_\u2019'-]+(?:\.[0-9]+)?|[\p{Script=Han}]+|[^\s]/giu, (token, offset: number) => {
    if (words.has(token.toLowerCase()) || token.replace(chinese, '') === '') {
      seen++;
      return token;
    }
    if (/^[.,:;!?%$()，。：、（）！]$/.test(token)) return token;
    if (/^\d{1,8}(?:\.\d{1,12})?$/.test(token) && valuePrefix.test(value.slice(0, offset))) return token;
    masked = true;
    return '…';
  });
  if (seen && (!masked || seen >= 2)) return projected.replace(/\s+/gu, ' ').trim();
}

export function rejectionReason(raw: unknown, label?: string): string | undefined {
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return MISSING_REASON;
  if (typeof raw === 'string' && raw.length > 4096) return hidden;
  if ((typeof raw === 'string' || typeof raw === 'number') && bareCode.test(String(raw).trim())) return String(raw).trim();
  if (typeof raw === 'string' && raw.trimStart().startsWith('{')) {
    try { raw = JSON.parse(raw); } catch { return hidden; }
  }
  let message = raw, code: unknown;
  if (isRecord(raw)) {
    message = raw.msg ?? raw.message;
    code = raw.code;
  } else if (typeof raw === 'string') {
    // A leading account number or verification code is not a typed error code.
    // Check the whole string before splitting, even if the tail would be redacted.
    if (sensitive.test(raw)) return hidden;
    const detail = /^(?:code|label):\s*(-?\d{3,6}|[A-Z_]+),\s*(?:msg|message):\s*(.+)$/i.exec(raw.trim());
    if (detail) {
      code = detail[1];
      message = detail[2];
    } else {
      const prefixed = /^(-\d{4})[:\s]+(.+)$/.exec(raw.trim());
      if (prefixed && bareCode.test(prefixed[1]!)) {
        code = prefixed[1];
        message = prefixed[2];
      }
    }
  }
  const displayCode = (typeof code === 'string' || typeof code === 'number') && /^-?\d{3,6}$/.test(String(code))
    ? String(code) : diagnosticLabel(code);
  const detail = typeof message === 'string' ? safeMessage(message.trim()) : undefined;
  const note = [displayCode !== label ? displayCode : undefined, detail].filter(Boolean).join(' · ');
  if (note) return note;
  return label ? undefined : hidden;
}
