import { addressOf } from '../../src/aster/eip712.ts';

const defaultAgent = addressOf('0x' + '11'.repeat(32));
/** 只提供 Hyperliquid 三个公开授权查询的离线应答。 */
export function agentResponse(type: unknown, owner: string, agent = defaultAgent): Response | null {
  if (type === 'userRole') return Response.json({ role: 'agent', data: { user: owner } });
  if (type === 'extraAgents') return Response.json([{ address: agent, name: 'offline', validUntil: 4_102_444_800_000 }]);
  return null;
}
