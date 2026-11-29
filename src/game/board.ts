import type { CellType, LevelData } from './types';
import { idxToPos, posEqual, posToIdx, type Pos } from './dirs';

export const inBounds = (p: Pos, width: number, height: number): boolean =>
  p.x >= 0 && p.y >= 0 && p.x < width && p.y < height;

export const cellAt = (level: Pick<LevelData, 'base' | 'width'>, p: Pos): CellType | undefined =>
  level.base[posToIdx(p, level.width)];

export const isWall = (level: Pick<LevelData, 'base' | 'width' | 'height'>, p: Pos): boolean => {
  if (!inBounds(p, level.width, level.height)) return true;
  return level.base[posToIdx(p, level.width)] === 'wall';
};

/** 冰面格：非墙且 base 标记为 ice；出界与墙都不是冰。 */
export const isIce = (level: Pick<LevelData, 'base' | 'width' | 'height'>, p: Pos): boolean => {
  if (!inBounds(p, level.width, level.height)) return false;
  return level.base[posToIdx(p, level.width)] === 'ice';
};

export const isGoal = (level: Pick<LevelData, 'goals'>, p: Pos): boolean =>
  level.goals.some((g) => posEqual(g, p));

export const boxIndexAt = (boxes: Pos[], p: Pos): number =>
  boxes.findIndex((b) => posEqual(b, p));

export const hasBox = (boxes: Pos[], p: Pos): boolean => boxIndexAt(boxes, p) >= 0;

export const allBoxesOnGoals = (boxes: Pos[], goals: Pos[]): boolean => {
  if (boxes.length !== goals.length) return false;
  return boxes.every((b) => goals.some((g) => posEqual(g, b)));
};

/** 每个目标是否已有箱子，返回与 goals 同序的布尔数组。 */
export const goalCoverage = (boxes: Pos[], goals: Pos[]): boolean[] =>
  goals.map((g) => hasBox(boxes, g));

export interface Occupancy {
  boxSet: Set<number>;
  wallSet: Set<number>;
}

export const buildOccupancy = (
  base: CellType[],
  boxes: Pos[],
  width: number,
): Occupancy => {
  const wallSet = new Set<number>();
  base.forEach((c, i) => {
    if (c === 'wall') wallSet.add(i);
  });
  const boxSet = new Set<number>(boxes.map((b) => posToIdx(b, width)));
  return { wallSet, boxSet };
};

/**
 * 玩家可达区域洪水填充：从 start 出发，可走格 = 非墙且无箱。
 * 同一箱位布局下，区域内任意格子互相可达（四向空走），这是求解器状态归并的依据。
 */
export const reachableRegion = (
  base: CellType[],
  boxes: Pos[],
  width: number,
  height: number,
  start: Pos,
): Set<number> => {
  const { wallSet, boxSet } = buildOccupancy(base, boxes, width);
  const seen = new Set<number>();
  const startIdx = posToIdx(start, width);
  if (wallSet.has(startIdx) || boxSet.has(startIdx)) return seen;
  const queue: number[] = [startIdx];
  seen.add(startIdx);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const p = idxToPos(cur, width);
    const neighbors: Pos[] = [
      { x: p.x, y: p.y - 1 },
      { x: p.x, y: p.y + 1 },
      { x: p.x - 1, y: p.y },
      { x: p.x + 1, y: p.y },
    ];
    for (const n of neighbors) {
      if (!inBounds(n, width, height)) continue;
      const ni = posToIdx(n, width);
      if (seen.has(ni) || wallSet.has(ni) || boxSet.has(ni)) continue;
      seen.add(ni);
      queue.push(ni);
    }
  }
  return seen;
};

/**
 * 在给定可达区域内，用 BFS 找一条从 from 到 to 的实际空走路线（坐标序列，不含 from，含 to）。
 * 调用方须保证 to 在 region 内；找不到返回 null。
 */
export const findWalkPath = (
  region: Set<number>,
  width: number,
  from: Pos,
  to: Pos,
): Pos[] | null => {
  const start = posToIdx(from, width);
  const target = posToIdx(to, width);
  if (start === target) return [];
  if (!region.has(target)) return null;
  const prev = new Map<number, number>();
  const queue: number[] = [start];
  const seen = new Set<number>([start]);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur === target) break;
    const p = idxToPos(cur, width);
    const neighbors: Pos[] = [
      { x: p.x, y: p.y - 1 },
      { x: p.x, y: p.y + 1 },
      { x: p.x - 1, y: p.y },
      { x: p.x + 1, y: p.y },
    ];
    for (const n of neighbors) {
      const ni = posToIdx(n, width);
      if (!region.has(ni) || seen.has(ni)) continue;
      seen.add(ni);
      prev.set(ni, cur);
      queue.push(ni);
    }
  }
  if (!seen.has(target)) return null;
  const path: Pos[] = [];
  let cur = target;
  while (cur !== start) {
    path.push(idxToPos(cur, width));
    cur = prev.get(cur)!;
  }
  path.reverse();
  return path;
};

/**
 * 棋盘快照指纹：墙/冰面布局、尺寸、目标位置决定求解问题本身；
 * 玩家与箱子的当前位置决定起始状态。任一变化都会让旧提示失效。
 */
export const boardFingerprint = (level: LevelData): string => {
  const baseStr = level.base
    .map((c) => (c === 'wall' ? '#' : c === 'ice' ? 'I' : '.'))
    .join('');
  const goalStr = [...level.goals]
    .map((g) => `${g.x},${g.y}`)
    .sort()
    .join('|');
  const boxStr = [...level.boxes].map((b) => `${b.x},${b.y}`).sort().join('|');
  return [
    `${level.width}x${level.height}`,
    baseStr,
    `g:${goalStr}`,
    `b:${boxStr}`,
    `p:${level.player.x},${level.player.y}`,
  ].join(';');
};
