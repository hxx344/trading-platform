import { utc } from '../monitor/MonitorFundingHistory.tsx';
import { NativeAccountCard, type NativeAccountField } from './NativeVenueAccount.tsx';
import {
  HL_ACCOUNT_STATUS_LABELS, NATIVE_HL_ACCOUNT_ENDPOINT, NATIVE_HL_ACCOUNT_REMOVE_ENDPOINT, buildHlAccountBody,
  hlExpiryNote, parseHlAccountView, type HlAccountView,
} from './native-hyperliquid.ts';

// 原生跨所的 Hyperliquid 账户卡片（docs/native-spread.md《Hyperliquid 场所》），共用 NativeAccountCard。
type Props = { id: string; now: number; onClose: () => void; onSaved: () => void; onExpired: () => void };

const HL_HELP = '在 Hyperliquid「More → API」为交易账户授权一个专用 API 钱包，把交易账户地址和该 API 钱包的私钥填在这里。API 钱包只能下单与撤单，不能提币；私钥只存在服务器数据目录的 0600 文件里，仅执行进程读取。保存时会向 Hyperliquid 核实授权。';
const HL_REMOVE_CONFIRM = '移除后立即删除服务器上的 API 钱包私钥并停用 Hyperliquid 场所；账户有未结束任务时会被拒绝，须先完成核对。确认移除？';
const HL_FIELDS: readonly NativeAccountField[] = [
  { key: 'address', name: 'hyperliquid-account-address', label: '交易账户地址', secret: false, inputMode: 'text', maxLength: 42, placeholder: '0x…（主账户地址；用子账户交易时填子账户地址）' },
  { key: 'privateKey', idSuffix: 'key', name: 'hyperliquid-agent-key', label: 'API 钱包私钥', secret: true, maxLength: 66, placeholder: '64 位十六进制；不要填主账户私钥' },
  { key: 'master', name: 'hyperliquid-master-address', label: '所属主账户地址（仅子账户填写）', secret: false, inputMode: 'text', maxLength: 42, placeholder: '主账户自己下单时留空', required: false },
];
const buildHl = (values: Readonly<Record<string, string>>) => buildHlAccountBody(values.address ?? '', values.privateKey ?? '', values.master ?? '');

export function HyperliquidAccountForm({ id, now, onClose, onSaved, onExpired }: Props) {
  return <NativeAccountCard<HlAccountView>
    id={id} name="Hyperliquid" help={HL_HELP}
    endpoint={NATIVE_HL_ACCOUNT_ENDPOINT} removeEndpoint={NATIVE_HL_ACCOUNT_REMOVE_ENDPOINT}
    savedMessage="已保存 Hyperliquid 账户，API 钱包授权已核实。" removeConfirm={HL_REMOVE_CONFIRM}
    fields={HL_FIELDS} parseView={parseHlAccountView} buildBody={buildHl}
    onClose={onClose} onSaved={onSaved} onExpired={onExpired}
    renderStatus={view => {
      const expiry = hlExpiryNote(view, now);
      return <>
        <p>{view.available ? HL_ACCOUNT_STATUS_LABELS[view.status] : '当前环境无法配置账户'}</p>
        {view.addressMasked ? <p>交易账户：<span className="mono">{view.addressMasked}</span>{view.masterMasked ? <>（子账户，所属主账户 <span className="mono">{view.masterMasked}</span>）</> : null}</p> : null}
        {view.agentMasked ? <p>API 钱包：<span className="mono">{view.agentMasked}</span></p> : null}
        {view.configured ? <p>{view.validUntil ? `授权到期时间：${utc(view.validUntil)}` : '授权到期时间未知'}{view.updatedAt ? `；最近保存：${utc(view.updatedAt)}` : ''}</p> : null}
        {expiry ? <p className="variational-session-warning">{expiry}</p> : null}
        {view.error ? <p className="variational-session-warning">{view.error}</p> : null}
      </>;
    }}
  />;
}
