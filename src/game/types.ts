import type { Dir, Pos } from './dirs';

/**
 * 棋盘分层模型：
 * - base：底层，每格是墙 wall、普通可走格 floor 或冰面 ice；目标点挂在可走格之上（可与玩家/箱叠加）。
 * - 占用层：玩家一个，箱子若干；实体只允许落在可走格（floor/ice）。
 *
 * 冰面语义：玩家在冰上仍逐格走；箱子被推入冰面后沿推力方向自动滑行，
 * 直到首格普通地停下，或在墙/边界/另一箱前一格停下；经过冰上目标不算到位停止。
 */
export type CellType = 'wall' | 'floor' | 'ice';

export interface LevelData {
  id: string;
  name: string;
  width: number;
  height: number;
  /** 长度 width*height，按行优先索引。 */
  base: CellType[];
  /** 目标格坐标，可与玩家或箱子重叠，箱移走后目标仍在。 */
  goals: Pos[];
  player: Pos;
  boxes: Pos[];
  createdAt: number;
  updatedAt: number;
}

/** 编辑器内部使用的逐格放置内容（互斥工具，提交时拆成分层数据）。 */
export type EditorTool = 'wall' | 'floor' | 'ice' | 'goal' | 'box' | 'player' | 'erase';

export interface EditorCell {
  wall: boolean;
  /** 非墙格是否为冰面；与 goal/box/player 可叠加，与 wall 互斥。 */
  ice: boolean;
  goal: boolean;
  box: boolean;
  player: boolean;
}

export interface EditorBoard {
  width: number;
  height: number;
  cells: EditorCell[];
}

/** 一次移动的结果记录，用于撤销与回放。 */
export interface MoveRecord {
  dir: Dir;
  /** 是否发生了推箱。 */
  pushed: boolean;
  /** 推箱时被推动的箱子序号（boxes 数组下标）。 */
  boxIndex?: number;
  from: Pos;
  to: Pos;
  /** 推箱时箱子的起点与落点（冰面滑行时落点可能远离起点）。 */
  boxFrom?: Pos;
  boxTo?: Pos;
  /**
   * 推箱时箱子经过的每一格（含起点 boxFrom 与终点 boxTo）。
   * 普通推箱只有两格；冰面滑行含完整轨迹，供动画逐格演示与撤销整段恢复。
   */
  boxPath?: Pos[];
  /** 移动后是否处于通关态。 */
  wonAfter: boolean;
}

export interface GameState {
  player: Pos;
  boxes: Pos[];
  /** 历史记录，栈顶为最近一步；重开清空，撤销弹出。 */
  history: MoveRecord[];
  won: boolean;
}

/** 求解器产出的单步计划：先走一段空走，再沿 dir 推一次箱。 */
export interface PushStep {
  dir: Dir;
  boxIndex: number;
  /** 推动前玩家空走经过的格子（含起点之外的每一步落点，不含推箱落点）。 */
  walk: Pos[];
  playerFrom: Pos;
  playerTo: Pos;
  boxFrom: Pos;
  boxTo: Pos;
  /** 箱子轨迹（含 boxFrom 与 boxTo）；冰面滑行时为多格，普通推箱为两格。 */
  boxPath: Pos[];
}

/**
 * 出手前预览：与实走共用同一份 planMove 计算，保证预览轨迹即真实结果。
 * - ok=false 时给出 wall/blocked 原因，UI 仅做阻断闪烁，不产生移动记录；
 * - ok=true 时列出玩家落点、箱子轨迹（含经过格与停点），动画只演这一已算动作。
 */
export type MovePreview =
  | {
      ok: true;
      dir: Dir;
      playerFrom: Pos;
      playerTo: Pos;
      pushed: boolean;
      boxIndex?: number;
      boxFrom?: Pos;
      boxTo?: Pos;
      /** 箱子经过格（含起点与停点）；未推箱为空数组。 */
      boxPath: Pos[];
    }
  | { ok: false; dir: Dir; reason: 'wall' | 'blocked' };

export type SolveStatus = 'solved' | 'budget' | 'unsolvable';

export interface SolveResult {
  status: SolveStatus;
  /** solved 时为完整推动计划，其余为空。 */
  steps: PushStep[];
  /** 最少推动次数；budget/unsolvable 时为 null。 */
  minPushes: number | null;
  /** budget 时给出已探到的最优候选（可能为空数组表示还没找到任何解）。 */
  candidate: PushStep[];
  candidatePushes: number | null;
  /** 统计信息，便于核对预算与证明完整性。 */
  exploredStates: number;
  budget: number;
  /** 固定求解时的棋盘快照指纹；棋盘改动后该结果立即失效。 */
  fingerprint: string;
}

/** 存入 IndexedDB 的关卡会话（试玩进度）。 */
export interface SessionRecord {
  levelId: string;
  player: Pos;
  boxes: Pos[];
  history: MoveRecord[];
  won: boolean;
  /** 棋盘纪元，随重开递增并持久化，保证重开前的提示跨会话仍不可执行。 */
  epoch: number;
  updatedAt: number;
}

/** 提示历史：只保留结果，棋盘改动后不可直接执行。 */
export interface HintRecord {
  id: string;
  levelId: string;
  createdAt: number;
  fingerprint: string;
  /**
   * 棋盘纪元：每次重开 +1。即使重开后局面坐标恰好与快照相同，
   * 纪元不同也判定为“仅历史、不可直接执行”，符合快照固定语义。
   */
  epoch: number;
  status: SolveStatus;
  minPushes: number | null;
  candidatePushes: number | null;
  exploredStates: number;
  budget: number;
  steps: PushStep[];
}
