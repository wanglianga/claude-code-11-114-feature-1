import type { GameState, LevelData, MovePreview, MoveRecord } from './types';
import { addDir, posEqual, type Dir, type Pos } from './dirs';
import { allBoxesOnGoals, hasBox, isIce, isWall } from './board';

export const initGameState = (level: LevelData): GameState => ({
  player: { ...level.player },
  boxes: level.boxes.map((b) => ({ ...b })),
  history: [],
  won: false,
});

export type MoveOutcome =
  | { ok: true; state: GameState; record: MoveRecord }
  | { ok: false; reason: 'wall' | 'blocked' };

/**
 * 计算一次推箱后箱子的完整轨迹（含起点 boxStart 与最终停点）。
 *
 * 冰面规则（题目固定语义）：
 * - 箱子进入的第一格由调用方保证可进入（非墙、无其他箱）；
 * - 之后逐格向前：下一格是墙/出界/另一箱，则停在“当前格”（阻挡前最后可占格）；
 * - 落到普通地（floor）立即停；落到冰面（ice）才继续滑；
 * - 目标只是底层标记，经过冰上目标不产生停止，只有最终停格才判定上目标。
 *
 * 逐格检查、不缓存静态直线段：动态阻挡（箱子被移走/放入）每次都按当前 boxes 重算，
 * 因此绝不会把上一次的旧终点当作本次碰撞结果。
 */
export const computeBoxSlide = (
  level: Pick<LevelData, 'base' | 'width' | 'height'>,
  boxes: Pos[],
  boxStart: Pos,
  dir: Dir,
): Pos[] => {
  const path: Pos[] = [{ ...boxStart }];
  let cur: Pos = { ...boxStart };
  for (;;) {
    const next = addDir(cur, dir);
    // 遇墙/边界：停在当前格（阻挡前最后可占格）。
    if (isWall(level, next)) break;
    // 遇另一箱：同样停在当前格。移动中的箱子自身位于 cur/起点，不可能与前方 next 相撞。
    if (hasBox(boxes, next)) break;
    path.push({ ...next });
    cur = next;
    // 首格普通地即停；只有仍在冰面上才继续滑行。
    if (!isIce(level, cur)) break;
  }
  return path;
};

/**
 * 出手前的统一动作规划：纯函数、不改状态。预览与实走都调用它，
 * 从根上保证“预览列出的经过格/停点”就是“真实停下的位置”。
 */
export const planMove = (
  level: Pick<LevelData, 'base' | 'width' | 'height' | 'goals'>,
  state: GameState,
  dir: Dir,
): MovePreview => {
  const playerFrom: Pos = { ...state.player };
  const target = addDir(playerFrom, dir);
  if (isWall(level, target)) {
    return { ok: false, dir, reason: 'wall' };
  }
  const bi = state.boxes.findIndex((b) => posEqual(b, target));
  if (bi < 0) {
    // 普通空走（冰面上玩家也只走一格，不滑行）。
    return {
      ok: true,
      dir,
      playerFrom,
      playerTo: { ...target },
      pushed: false,
      boxPath: [],
    };
  }

  // 前方有箱：箱后第一格必须是空的可走格，有墙或另一箱都拒绝（不连推）。
  const beyond = addDir(target, dir);
  if (isWall(level, beyond) || hasBox(state.boxes, beyond)) {
    return { ok: false, dir, reason: 'blocked' };
  }

  // 推入后沿冰道滑行，得到完整轨迹；无冰时轨迹只有 [起点, 落点] 两格。
  const boxPath = computeBoxSlide(level, state.boxes, target, dir);
  const boxTo = boxPath[boxPath.length - 1];
  return {
    ok: true,
    dir,
    playerFrom,
    playerTo: { ...target },
    pushed: true,
    boxIndex: bi,
    boxFrom: { ...target },
    boxTo: { ...boxTo },
    boxPath,
  };
};

/**
 * 执行一步四向移动（玩家逐格走；箱入冰则整段滑行）。
 * - 前方是墙/出界：不可移动；
 * - 前方有箱：仅当箱后一格是可走格（非墙、无箱）时推动这一个箱，箱子按冰面规则滑到停点；
 *   不拉箱、不连推、不斜走；
 * - 一次“推动 + 整段滑行”只产生一条历史记录（一次撤销动作）；
 * - 目标只在底层，经过目标不算停，全部箱子位于目标上即通关。
 */
export const applyMove = (
  level: Pick<LevelData, 'base' | 'width' | 'height' | 'goals'>,
  state: GameState,
  dir: Dir,
): MoveOutcome => {
  if (state.won) {
    return { ok: false, reason: 'wall' };
  }
  const plan = planMove(level, state, dir);
  if (!plan.ok) {
    return { ok: false, reason: plan.reason };
  }

  const boxes = state.boxes.map((b) => ({ ...b }));
  let pushed = false;
  let boxIndex: number | undefined;
  let boxFrom: Pos | undefined;
  let boxTo: Pos | undefined;
  let boxPath: Pos[] | undefined;
  if (plan.pushed && plan.boxIndex !== undefined && plan.boxFrom && plan.boxTo) {
    boxIndex = plan.boxIndex;
    boxFrom = { ...plan.boxFrom };
    boxTo = { ...plan.boxTo };
    boxPath = plan.boxPath.map((p) => ({ ...p }));
    boxes[boxIndex] = { ...boxTo };
    pushed = true;
  }

  const wonAfter = allBoxesOnGoals(boxes, level.goals);
  const record: MoveRecord = {
    dir,
    pushed,
    boxIndex,
    from: plan.playerFrom,
    to: plan.playerTo,
    boxFrom,
    boxTo,
    boxPath,
    wonAfter,
  };
  const next: GameState = {
    player: { ...plan.playerTo },
    boxes,
    history: [...state.history, record],
    won: wonAfter,
  };
  return { ok: true, state: next, record };
};

/**
 * 撤销一步：逆序回放记录。
 * - 普通移动：玩家退回 from；
 * - 推箱（含整段冰面滑行）：箱子一次性退回 boxFrom（轨迹起点），玩家退回 from；
 *   即“推动 + 滑行”整体作为一次撤销动作，不会逐格回退；
 * - 通关后仍可撤销，撤销连胜利态一起按当前局面重新计算（撤销通关必须正确复位）。
 */
export const undoMove = (
  level: Pick<LevelData, 'goals'>,
  state: GameState,
): GameState | null => {
  const last = state.history[state.history.length - 1];
  if (!last) return null;
  const boxes = state.boxes.map((b) => ({ ...b }));
  if (last.pushed && last.boxIndex !== undefined && last.boxFrom) {
    boxes[last.boxIndex] = { ...last.boxFrom };
  }
  const won = allBoxesOnGoals(boxes, level.goals);
  return {
    player: { ...last.from },
    boxes,
    history: state.history.slice(0, -1),
    won,
  };
};

/** 重开：回到关卡初始局面，清空历史；通关态一并清除。 */
export const restartLevel = (level: LevelData): GameState => initGameState(level);

/** 推动次数统计（提示只优化推动数，空走不计；整段滑行仍只算一次推动）。 */
export const countPushes = (state: GameState): number =>
  state.history.filter((m) => m.pushed).length;

export const countMoves = (state: GameState): number => state.history.length;

/** 判断某步移动是否让箱子离开了目标（用于核查“离开目标”场景）。 */
export const leavesGoal = (level: Pick<LevelData, 'goals'>, record: MoveRecord): boolean => {
  if (!record.pushed || !record.boxFrom || !record.boxTo) return false;
  const fromOnGoal = level.goals.some((g) => posEqual(g, record.boxFrom!));
  const toOnGoal = level.goals.some((g) => posEqual(g, record.boxTo!));
  return fromOnGoal && !toOnGoal;
};
