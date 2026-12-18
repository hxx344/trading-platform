// The asset overview's cultivation realm: the ledger total in CNY mapped onto the realms of the novel 仙逆, with the
// progress to the next one. Display only; docs/asset.md《修为境界》 has the table. Kept free of the DOM for the tests.

type Realm = { name: string; step: string; floor: number };

const WAN = 10_000, YI = 100_000_000;
const LAYERS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二', '十三', '十四', '十五'];
/** 凝气 layer floors in 万; the first starts at zero. */
const LAYER_FLOORS = [0, 0.2, 0.5, 0.8, 1.2, 1.6, 2, 2.5, 3, 3.6, 4.3, 5, 6, 7, 8.5];

/** Ascending by floor; a total at or above a floor is in that realm. */
export const REALMS: readonly Realm[] = [
  ...LAYER_FLOORS.map((floor, i) => ({ name: '凝气' + LAYERS[i] + '层', step: '第一步', floor: floor * WAN })),
  { name: '筑基', step: '第一步', floor: 10 * WAN },
  { name: '结丹', step: '第一步', floor: 50 * WAN },
  { name: '元婴', step: '第一步', floor: 200 * WAN },
  { name: '化神', step: '第一步', floor: 1000 * WAN },
  { name: '婴变', step: '第一步', floor: 3000 * WAN },
  { name: '问鼎', step: '第一步', floor: YI },
  { name: '阴虚', step: '第二步', floor: 3 * YI },
  { name: '阳实', step: '第二步', floor: 10 * YI },
  { name: '窥涅', step: '第二步', floor: 30 * YI },
  { name: '净涅', step: '第二步', floor: 80 * YI },
  { name: '碎涅', step: '第二步', floor: 150 * YI },
  { name: '空涅', step: '第三步', floor: 300 * YI },
  { name: '空灵', step: '第三步', floor: 500 * YI },
  { name: '空玄', step: '第三步', floor: 1000 * YI },
  { name: '空劫', step: '第三步', floor: 2000 * YI },
  { name: '金尊', step: '第三步', floor: 5000 * YI },
  { name: '天尊', step: '第三步', floor: 10000 * YI },
  { name: '踏天', step: '第三步', floor: 30000 * YI },
];

export type Cultivation = {
  realm: string;
  step: string;
  /** The next realm's name, null at the top or before entering the path. */
  next: string | null;
  /** CNY still needed to reach the next realm. */
  remaining: number | null;
  /** 0..1 between the current floor and the next one. */
  progress: number;
};

/** Amounts in 万 / 亿, the way the realm table is written. */
export function cnyShort(n: number): string {
  const abs = Math.abs(n), sign = n < 0 ? '-' : '';
  const fixed = (v: number) => v.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  if (abs >= YI) return sign + fixed(abs / YI) + ' 亿';
  if (abs >= WAN) return sign + fixed(abs / WAN) + ' 万';
  return sign + Math.round(abs).toLocaleString('zh-CN');
}

export function cultivation(cny: number): Cultivation | null {
  if (!Number.isFinite(cny)) return null;
  if (cny < 0) return { realm: '凡人', step: '尚未入道', next: REALMS[0].name, remaining: -cny, progress: 0 };
  let index = 0;
  while (index + 1 < REALMS.length && cny >= REALMS[index + 1].floor) index++;
  const realm = REALMS[index], next = REALMS[index + 1];
  if (!next) return { realm: realm.name, step: realm.step, next: null, remaining: null, progress: 1 };
  return { realm: realm.name, step: realm.step, next: next.name, remaining: next.floor - cny, progress: (cny - realm.floor) / (next.floor - realm.floor) };
}
