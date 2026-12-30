import type { PairConfig } from '../../../src/crossex/types.ts';
import { useCrossExSession } from './use-crossex-session.ts';
import { orderCommands } from './order-commands.ts';
import { portfolioCommands } from './portfolio-commands.ts';
import { riskCommands } from './risk-commands.ts';
import { taskCommands } from './task-commands.ts';

export function useCrossEx(onExpired: () => void, retired: boolean, showHistory = false, initialPair?: PairConfig) {
  const { view, commands } = useCrossExSession(onExpired, retired, showHistory, initialPair);
  return {
    ...view,
    ...orderCommands(commands),
    ...portfolioCommands(commands),
    ...riskCommands(commands),
    ...taskCommands(commands),
  };
}

export type CrossExVM = ReturnType<typeof useCrossEx>;
