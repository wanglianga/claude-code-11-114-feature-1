import { describe, expect, it } from 'vitest';
import { boardToLevel, parseAscii, applyTool, createBoard, levelToAscii } from '../editor';
import {
  applyMove,
  computeBoxSlide,
  countPushes,
  initGameState,
  planMove,
  undoMove,
} from '../engine';
import {
  expandStepsToDirs,
  makeFingerprint,
  solveLevel,
  verifyPlan,
} from '../solver';
import { buildSampleLevel } from '../samples';
import type { LevelData } from '../types';
import { posToIdx, type Pos } from '../dirs';

/**
 * 注意：boardToLevel 会外围补墙，原 ASCII 坐标在 LevelData 中平移 (+1,+1)。
 */
const levelOf = (rows: string[]): LevelData => boardToLevel(parseAscii(rows), 't');

const play = (lv: LevelData, dirs: readonly ('up' | 'down' | 'left' | 'right')[]) => {
  let s = initGameState(lv);
  for (const d of dirs) {
    const r = applyMove(lv, s, d);
    if (!r.ok) throw new Error(`移动失败：${d}（${r.reason}）`);
    s = r.state;
  }
  return s;
};

const eq = (a: Pos, x: number, y: number) => expect(a).toEqual({ x, y });

describe('冰面滑行规则（引擎）', () => {
  it('箱入冰沿推向滑到首格普通地即停，经过格与停点写入同一条记录', () => {
    // 原行 # @$III.    # 补墙后：玩家(3,2) 箱(4,2) 冰(5-7,2) 普通地目标(8,2)
    const lv = buildSampleLevel('iceLane');
    const s0 = initGameState(lv);
    const plan = planMove(lv, s0, 'right');
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.pushed).toBe(true);
    expect(plan.boxPath.map((p) => [p.x, p.y])).toEqual([
      [4, 2],
      [5, 2],
      [6, 2],
      [7, 2],
      [8, 2],
    ]);
    eq(plan.boxTo!, 8, 2);

    const r = applyMove(lv, s0, 'right');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // 预览与实走完全一致：同一 planMove 计算，停点相同。
    eq(r.state.boxes[r.record.boxIndex!], 8, 2);
    eq(r.record.boxTo!, 8, 2);
    expect(r.record.boxPath).toEqual(plan.boxPath);
    expect(r.state.won).toBe(true);
    // 推动 + 整段滑行只算一次推动、一条历史。
    expect(countPushes(r.state)).toBe(1);
    expect(r.state.history).toHaveLength(1);
  });

  it('贴墙冰：箱滑到冰上目标后被外墙挡停，正好停在目标格', () => {
    // 原行 # @$III%# 补墙后：目标在冰面 (8,2)，其右 (9,2) 为外墙。
    const lv = buildSampleLevel('iceWall');
    const s = play(lv, ['right']);
    expect(s.boxes[0]).toEqual({ x: 8, y: 2 });
    expect(s.won).toBe(true);
    // 停格本身仍是冰面。
    expect(lv.base[posToIdx({ x: 8, y: 2 }, lv.width)]).toBe('ice');
  });

  it('滑过冰上目标不算停：箱越过中间目标，停在后面的普通地且不胜利', () => {
    // 三行关，中线补墙后 y=2：箱(4,2) 冰(5,2)(7,2) 冰上目标(6,2) 普通地(8,2) 无目标。
    const lv = levelOf([
      '###########',
      '# @$I%I   #',
      '###########',
    ]);
    const r = applyMove(lv, initGameState(lv), 'right');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const path = r.record.boxPath!;
    expect(path).toContainEqual({ x: 6, y: 2 }); // 确实经过冰上目标
    expect(r.state.boxes[0]).toEqual({ x: 8, y: 2 }); // 停在普通地
    expect(r.state.won).toBe(false); // 经过目标不算到位
  });

  it('动态阻挡：冰道中间有箱则提前停；移走阻挡后按当前局面重算，不复用旧终点', () => {
    const lv = levelOf([
      '###########',
      '# @$III.  #',
      '###########',
    ]);
    // 补墙后：玩家(3,2) 箱(4,2) 冰(5-7,2) 普通地(8,2)。
    const startBox: Pos = { x: 4, y: 2 };
    // 情况一：在冰道 (6,2) 放一个阻挡箱。
    const withBlocker: Pos[] = [startBox, { x: 6, y: 2 }];
    const pathBlocked = computeBoxSlide(lv, withBlocker, startBox, 'right');
    expect(pathBlocked[pathBlocked.length - 1]).toEqual({ x: 5, y: 2 }); // 挡在阻挡前最后可占格
    // 情况二：移走阻挡箱，同一方向应一路滑到普通地 (8,2)。
    const pathClear = computeBoxSlide(lv, [startBox], startBox, 'right');
    expect(pathClear[pathClear.length - 1]).toEqual({ x: 8, y: 2 });
    expect(pathClear).not.toEqual(pathBlocked); // 没有把旧终点当当前碰撞
  });

  it('无推位：箱后是墙或另一箱时拒绝推动，只阻断不入历史；玩家撞墙返回 wall', () => {
    // 箱贴右墙：补墙后箱 (4,2)，(5,2) 为外墙。
    const wallLv = levelOf(['#####', '# @$#', '#####']);
    const blocked = applyMove(wallLv, initGameState(wallLv), 'right');
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.reason).toBe('blocked');
    expect(initGameState(wallLv).history).toHaveLength(0);

    // 双箱相邻：不连推。
    const twinLv = levelOf(['########', '# @$$  #', '########']);
    const twin = planMove(twinLv, initGameState(twinLv), 'right');
    expect(twin.ok).toBe(false);
    if (!twin.ok) expect(twin.reason).toBe('blocked');

    // 玩家直接撞外墙。
    const wallHit = planMove(wallLv, initGameState(wallLv), 'up');
    expect(wallHit.ok).toBe(false);
    if (!wallHit.ok) expect(wallHit.reason).toBe('wall');
  });

  it('玩家在冰上仍逐格走，不滑行', () => {
    // 玩家前方是一片冰面且无箱：只移动一格。
    const lv = levelOf(['#######', '# @II #', '#######']);
    const r = applyMove(lv, initGameState(lv), 'right');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.record.pushed).toBe(false);
      expect(r.state.player).toEqual({ x: 4, y: 2 }); // 补墙后只走一格到冰面 (4,2)
    }
  });

  it('撤销：推动加整段滑行作为一次撤销，箱子整体退回起点且胜利态一起恢复', () => {
    const lv = buildSampleLevel('iceLane');
    const won = play(lv, ['right']);
    expect(won.won).toBe(true);
    expect(won.boxes[0]).toEqual({ x: 8, y: 2 });
    const undone = undoMove(lv, won)!;
    expect(undone.boxes[0]).toEqual({ x: 4, y: 2 }); // 整段退回，而非逐格
    expect(undone.player).toEqual({ x: 3, y: 2 });
    expect(undone.history).toHaveLength(0);
    expect(undone.won).toBe(false); // 撤销连胜利一起恢复
    // 撤销后可重新推动并再次通关。
    const again = applyMove(lv, undone, 'right');
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.state.won).toBe(true);
  });

  it('普通无冰关卡行为不变：推箱轨迹只有起点与落点两格', () => {
    const lv = levelOf(['#########', '# @$ .  #', '#########']);
    const r = applyMove(lv, initGameState(lv), 'right');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.record.boxPath).toEqual([
        { x: 4, y: 2 },
        { x: 5, y: 2 },
      ]);
    }
  });
});

describe('冰面求解器与提示一致性', () => {
  it('冰道关：一推即最优，计划携带完整滑行轨迹且回放通关、推动数一致', () => {
    const lv = buildSampleLevel('iceLane');
    const res = solveLevel(lv);
    expect(res.status).toBe('solved');
    expect(res.minPushes).toBe(1);
    expect(res.steps).toHaveLength(1);
    expect(res.steps[0].boxPath.map((p) => [p.x, p.y])).toEqual([
      [4, 2],
      [5, 2],
      [6, 2],
      [7, 2],
      [8, 2],
    ]);
    // 提示用同一规则：用引擎逐格回放计划，最终通关且推动数=最少推动数。
    let s = initGameState(lv);
    for (const d of expandStepsToDirs(res.steps)) {
      const out = applyMove(lv, s, d);
      expect(out.ok, d).toBe(true);
      if (out.ok) s = out.state;
    }
    expect(s.won).toBe(true);
    expect(countPushes(s)).toBe(res.minPushes);
  });

  it('贴墙冰与冰双箱样例均可解并回放通关', () => {
    for (const key of ['iceWall', 'iceTwin'] as const) {
      const lv = buildSampleLevel(key);
      const res = solveLevel(lv);
      expect(res.status, key).toBe('solved');
      let s = initGameState(lv);
      for (const d of expandStepsToDirs(res.steps)) {
        const out = applyMove(lv, s, d);
        expect(out.ok, `${key}:${d}`).toBe(true);
        if (out.ok) s = out.state;
      }
      expect(s.won, key).toBe(true);
      expect(countPushes(s), key).toBe(res.minPushes);
    }
  });

  it('verifyPlan 按当前冰面重算轨迹：合法计划通过，改冰道后旧计划被拒', () => {
    const lv = buildSampleLevel('iceLane');
    const res = solveLevel(lv);
    expect(verifyPlan(lv, lv.boxes, lv.player, res.steps)).toBe(true);

    // 改冰道：把 (6,2) 的冰面改成普通地，箱会提前停，旧轨迹/停点不再成立。
    const changed: LevelData = {
      ...lv,
      base: lv.base.map((c, i) =>
        i === posToIdx({ x: 6, y: 2 }, lv.width) && c === 'ice' ? 'floor' : c,
      ),
    };
    expect(makeFingerprint(changed)).not.toBe(makeFingerprint(lv));
    expect(verifyPlan(changed, changed.boxes, changed.player, res.steps)).toBe(false);
  });

  it('指纹随冰面增删变化：改冰道让旧提示标记为失效', () => {
    const lv = buildSampleLevel('iceLane');
    const f0 = makeFingerprint(lv);
    const addedIce: LevelData = {
      ...lv,
      base: lv.base.map((c, i) =>
        i === posToIdx({ x: 9, y: 2 }, lv.width) && c === 'floor' ? 'ice' : c,
      ),
    };
    expect(makeFingerprint(addedIce)).not.toBe(f0);
  });
});

describe('编辑器冰面工具与字符格式', () => {
  it('冰面工具切换 ice 标记，与墙互斥、与目标/箱可叠加', () => {
    let b = createBoard(4, 4);
    b = applyTool(b, { x: 1, y: 1 }, 'ice');
    expect(b.cells[1 * 4 + 1].ice).toBe(true);
    // 再放目标：冰面与目标叠加（冰上目标）。
    b = applyTool(b, { x: 1, y: 1 }, 'goal');
    expect(b.cells[1 * 4 + 1].ice).toBe(true);
    expect(b.cells[1 * 4 + 1].goal).toBe(true);
    // 在该格放墙：冰面与实体被清掉。
    b = applyTool(b, { x: 1, y: 1 }, 'wall');
    expect(b.cells[1 * 4 + 1].wall).toBe(true);
    expect(b.cells[1 * 4 + 1].ice).toBe(false);
    expect(b.cells[1 * 4 + 1].goal).toBe(false);
  });

  it('parseAscii 识别 I/%/E，levelToAscii 回显冰面字符', () => {
    const board = parseAscii(['#####', '#@I%#', '# E #', '#####']);
    const lv = boardToLevel(board, 't');
    // 补墙后原 (2,1)->(3,2) 为冰，(3,1)->(4,2) 为冰上目标，(2,2)->(3,3) 为冰上箱。
    expect(lv.base[posToIdx({ x: 3, y: 2 }, lv.width)]).toBe('ice');
    expect(lv.base[posToIdx({ x: 4, y: 2 }, lv.width)]).toBe('ice');
    expect(lv.goals).toContainEqual({ x: 4, y: 2 });
    expect(lv.boxes).toContainEqual({ x: 3, y: 3 });
    const rows = levelToAscii(lv);
    expect(rows.some((r) => r.includes('%'))).toBe(true);
    expect(rows.some((r) => r.includes('E'))).toBe(true);
    expect(rows.some((r) => r.includes('I'))).toBe(true);
  });
});
