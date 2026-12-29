import { createContext, useContext } from 'react';

// 保留各区组件实例。跨区填单先显示目标，再聚焦，避免重置草稿和重复订阅。
export const DeskJump = createContext<(selector: string, ticketKey?: string) => void>(() => {});
export const useDeskJump = () => useContext(DeskJump);
