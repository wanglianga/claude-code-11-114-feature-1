import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GameState, HintRecord, LevelData, MovePreview } from '../game/types';
import type { Dir } from '../game/dirs';
import { KEY_TO_DIR, addDir } from '../game/dirs';
import {
  applyMove,
  countMoves,
  countPushes,
  initGameState,
  planMove,
  restartLevel,
  undoMove,
} from '../game/engine';
import { reachableRegion, isGoal, isIce } from '../game/board';
import {
  DEFAULT_BUDGET,
  expandStepsToDirs,
  hintIsRunnable,
  solveLevel,
  verifyPlan,
} from '../game/solver';
import { BoardCanvas, type MoveAnim } from './BoardCanvas';
import type { WorkbenchStore } from '../storage/db';

interface PlayViewProps {
  levelId: string;
  store: WorkbenchStore;
  onExit: () => void;
  onEdit: (id: string) => void;
  showToast: (msg: string) => void;
}

/** 手动操作的预览停留时长（看清经过格与停点）；回放时用更短的预览。 */
const PREVIEW_MS_MANUAL = 280;
const PREVIEW_MS_REPLAY = 130;
const BLOCK_FLASH_MS = 260;

interface ActionResult {
  ok: boolean;
  won?: boolean;
  reason?: 'wall' | 'blocked';
}

export function PlayView({ levelId, store, onExit, onEdit, showToast }: PlayViewProps) {
  const [level, setLevel] = useState<LevelData | null>(null);
  const [game, setGame] = useState<GameState | null>(null);
  const [hints, setHints] = useState<HintRecord[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [solving, setSolving] = useState(false);
  const [budget, setBudget] = useState(DEFAULT_BUDGET);
  const [replaying, setReplaying] = useState(false);
  const [showRegion, setShowRegion] = useState(false);
  const [moveAnim, setMoveAnim] = useState<MoveAnim | null>(null);
  const [blockFlash, setBlockFlash] = useState<{ pos: { x: number; y: number }; key: number } | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  // 棋盘纪元：重开即递增，用于让重开前的提示一律失效（即使坐标回到快照）。
  const [epoch, setEpoch] = useState(0);
  const gameRef = useRef<GameState | null>(null);
  const levelRef = useRef<LevelData | null>(null);
  // 动作管线锁：预览 + 动画期间为 true，一律不收新移动（含撤销/重开）。
  const lockRef = useRef(false);
  const replayingRef = useRef(false);
  const animKeyRef = useRef(0);
  const animResolverRef = useRef<(() => void) | null>(null);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    gameRef.current = game;
  }, [game]);
  useEffect(() => {
    levelRef.current = level;
  }, [level]);
  useEffect(() => {
    replayingRef.current = replaying;
  }, [replaying]);
  useEffect(
    () => () => {
      mountedRef.current = false;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      // 释放可能等待中的动画 Promise，让回放循环经 mountedRef 检查后退出，不在卸载后 setState。
      animResolverRef.current?.();
      animResolverRef.current = null;
    },
    [],
  );

  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      timerRef.current = window.setTimeout(() => resolve(), ms);
    });

  const waitAnimEnd = () =>
    new Promise<void>((resolve) => {
      animResolverRef.current = resolve;
    });

  // 载入关卡并恢复本地保存的试玩进度。
  useEffect(() => {
    void (async () => {
      const lv = await store.getLevel(levelId);
      if (!lv) {
        setLoadError('关卡不存在，可能已被删除');
        return;
      }
      setLevel(lv);
      const session = await store.getSession(levelId);
      if (session && session.won !== undefined) {
        setGame({
          player: session.player,
          boxes: session.boxes,
          history: session.history,
          won: session.won,
        });
        setEpoch(session.epoch ?? 0);
        showToast('已恢复上次试玩进度');
      } else {
        setGame(initGameState(lv));
      }
      setHints(await store.listHints(levelId));
    })();
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [levelId]);

  // 局面变化即自动存盘（撤销、重开、回放均覆盖保存）。
  useEffect(() => {
    if (!level || !game) return;
    void store.putSession({
      levelId: level.id,
      player: game.player,
      boxes: game.boxes,
      history: game.history,
      won: game.won,
      epoch,
      updatedAt: Date.now(),
    });
  }, [level, game, epoch, store]);

  /** 把已算计划转成人类可读的预览文本：列出经过格与停点，并标注滑过目标。 */
  const describePlan = (lv: LevelData, plan: MovePreview): string => {
    if (!plan.ok) {
      return plan.reason === 'wall' ? '前方是墙或边界，无法移动' : '箱子被墙或另一箱挡住，无推位';
    }
    if (!plan.pushed) {
      return `空走一格 → (${plan.playerTo.x},${plan.playerTo.y})`;
    }
    const path = plan.boxPath;
    const passed = path.slice(1, -1);
    const stop = path[path.length - 1];
    const passGoal = passed.some((p) => isGoal(lv, p));
    const stopOnGoal = isGoal(lv, stop);
    const parts: string[] = [];
    parts.push(
      passed.length > 0
        ? `推箱经过 ${passed.map((p) => `(${p.x},${p.y})`).join('→')}`
        : '推箱一格',
    );
    parts.push(`停在 (${stop.x},${stop.y})${stopOnGoal ? '（目标）' : ''}`);
    if (passGoal) parts.push('经过冰上目标但不停留');
    if (path.slice(1).some((p) => isIce(lv, p))) parts.push('含冰面滑行');
    return parts.join('；');
  };

  /**
   * 统一动作管线（手动与回放共用）：
   * 1) planMove 一次性算出结果；阻断只闪烁不入历史；
   * 2) 先渲染预览（经过格/停点），锁输入；
   * 3) 再用 rAF 演这“同一已算动作”，结束后用 applyMove 提交（状态未变，重算结果必然相同）。
   */
  const runAction = useCallback(async (dir: Dir, fromReplay: boolean): Promise<ActionResult> => {
    const lv = levelRef.current;
    const g = gameRef.current;
    if (!lv || !g) return { ok: false };
    if (g.won) return { ok: false, reason: 'wall' };

    const plan = planMove(lv, g, dir);
    if (!plan.ok) {
      // 无推位/撞墙：在阻挡格短暂红色闪烁，不产生任何移动记录，也不锁定局面。
      const target = addDir(g.player, dir);
      setBlockFlash({ pos: target, key: ++animKeyRef.current });
      setPreviewText(describePlan(lv, plan));
      timerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setBlockFlash(null);
      }, BLOCK_FLASH_MS);
      return { ok: false, reason: plan.reason };
    }

    lockRef.current = true;
    animKeyRef.current += 1;
    const anim: MoveAnim = {
      key: animKeyRef.current,
      phase: 'preview',
      playerFrom: { ...plan.playerFrom },
      playerTo: { ...plan.playerTo },
      boxIndex: plan.pushed && plan.boxIndex !== undefined ? plan.boxIndex : -1,
      boxPath: plan.boxPath.map((p) => ({ ...p })),
    };
    setPreviewText(describePlan(lv, plan));
    setMoveAnim(anim);
    await wait(fromReplay ? PREVIEW_MS_REPLAY : PREVIEW_MS_MANUAL);
    if (!mountedRef.current) return { ok: false };

    // 切到播放阶段，BoardCanvas 用 rAF 沿同一轨迹插值；期间输入被 lockRef 拒绝。
    setMoveAnim((cur) => (cur && cur.key === anim.key ? { ...cur, phase: 'play' } : cur));
    await waitAnimEnd();
    if (!mountedRef.current) return { ok: false };

    // 提交：预览期间状态冻结，planMove 重算结果与已演动作逐格一致。
    const outcome = applyMove(lv, gameRef.current!, dir);
    setMoveAnim(null);
    setPreviewText(null);
    lockRef.current = false;
    if (!outcome.ok) return { ok: false, reason: outcome.reason };
    setGame(outcome.state);
    return { ok: true, won: outcome.state.won };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const move = useCallback(
    (dir: Dir) => {
      // 动画/预览进行中不收新移动；回放中也不接受手动插入。
      if (lockRef.current || replayingRef.current) return;
      void runAction(dir, false);
    },
    [runAction],
  );

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const dir = KEY_TO_DIR[ev.key];
      if (dir) {
        ev.preventDefault();
        move(dir);
      } else if (ev.key === 'z' || ev.key === 'Z') {
        ev.preventDefault();
        doUndo();
      } else if (ev.key === 'r' || ev.key === 'R') {
        ev.preventDefault();
        doRestart();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [move]);

  const doUndo = () => {
    const lv = levelRef.current;
    const g = gameRef.current;
    // 动作锁定中（预览/动画）不允许撤销，保证撤销的是完整动作。
    if (!lv || !g || replayingRef.current || lockRef.current) return;
    const prev = undoMove(lv, g);
    if (prev) {
      setPreviewText(null);
      setGame(prev);
    }
  };

  const doRestart = () => {
    const lv = levelRef.current;
    if (!lv || replayingRef.current || lockRef.current) return;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    animResolverRef.current = null;
    lockRef.current = false;
    setMoveAnim(null);
    setBlockFlash(null);
    setPreviewText(null);
    setReplaying(false);
    setEpoch((e) => e + 1);
    setGame(restartLevel(lv));
  };

  const regionHighlight = useMemo(() => {
    if (!level || !game || !showRegion) return null;
    return reachableRegion(level.base, game.boxes, level.width, level.height, game.player);
  }, [level, game, showRegion]);

  const requestHint = async () => {
    if (!level || !game || solving) return;
    setSolving(true);
    // 让 spinner 先渲染，再执行同步搜索。
    await new Promise((r) => window.setTimeout(r, 30));
    const snapshot: LevelData = {
      ...level,
      player: { ...game.player },
      boxes: game.boxes.map((b) => ({ ...b })),
    };
    const result = solveLevel(snapshot, { budget });
    const record: HintRecord = {
      id: `hint_${Date.now().toString(36)}_${Math.floor(performance.now())}`,
      levelId: level.id,
      createdAt: Date.now(),
      fingerprint: result.fingerprint,
      epoch,
      status: result.status,
      minPushes: result.minPushes,
      candidatePushes: result.candidatePushes,
      exploredStates: result.exploredStates,
      budget: result.budget,
      steps: result.steps,
    };
    await store.addHint(record);
    setHints(await store.listHints(level.id));
    setSolving(false);
  };

  const replayHint = (hint: HintRecord) => {
    const lv = levelRef.current;
    const g = gameRef.current;
    if (!lv || !g || replayingRef.current || lockRef.current) return;
    const snapshot: LevelData = {
      ...lv,
      player: { ...g.player },
      boxes: g.boxes.map((b) => ({ ...b })),
    };
    if (!hintIsRunnable(hint, snapshot, epoch)) {
      showToast('提示对应快照已变化（改墙/移箱/重开），仅保留历史，不能执行');
      return;
    }
    // 回放前自检：计划必须与当前局面逐格吻合（含冰面滑行轨迹）且最终通关。
    const ok = verifyPlan(lv, g.boxes, g.player, hint.steps);
    if (!ok) {
      showToast('路线自检失败，已阻止执行');
      return;
    }
    const dirs = expandStepsToDirs(hint.steps);
    setReplaying(true);
    void (async () => {
      let lastWon = false;
      for (const dir of dirs) {
        if (!mountedRef.current) break;
        const r = await runAction(dir, true);
        if (!r.ok) {
          showToast('回放中断：某一步无法执行');
          break;
        }
        lastWon = r.won === true;
      }
      if (mountedRef.current) {
        setReplaying(false);
        if (!lastWon) showToast('回放结束但未通关，请检查关卡');
      }
    })();
  };

  // BoardCanvas 动画结束回调：resolve 掉等待中的播放承诺。
  const handleAnimEnd = () => {
    animResolverRef.current?.();
    animResolverRef.current = null;
  };

  if (loadError) {
    return (
      <div className="app">
        <p className="error-list">{loadError}</p>
        <button className="btn" onClick={onExit}>
          返回列表
        </button>
      </div>
    );
  }
  if (!level || !game) {
    return <div className="app muted">载入中…</div>;
  }

  const inputBusy = replaying || lockRef.current;

  return (
    <div className="app">
      <header className="app-header">
        <h1>{level.name}</h1>
        <span className="sub">
          方向键/WASD 移动 · 冰面箱会滑行 · Z 撤销 · R 重开 · 进度自动保存到 IndexedDB
        </span>
      </header>
      <div className="layout">
        <section className="panel">
          <BoardCanvas
            mode="play"
            level={level}
            state={game}
            editorBoard={null}
            highlight={regionHighlight}
            moveAnim={moveAnim}
            blockFlash={blockFlash}
            onAnimEnd={handleAnimEnd}
          />
          <div className="preview-line" aria-live="polite">
            {previewText ?? '出手前在此预览经过格与停点；动画期间不接收新移动。'}
          </div>
          <div className="legend">
            <span className="legend-item"><i className="swatch ice" />冰面</span>
            <span className="legend-item"><i className="swatch trail" />经过格</span>
            <span className="legend-item"><i className="swatch stop" />停点</span>
            <span className="legend-item"><i className="swatch block" />阻挡</span>
          </div>
          <div className="stat-row" style={{ marginTop: 12 }}>
            <span>
              步数 <b>{countMoves(game)}</b>
            </span>
            <span>
              推动 <b>{countPushes(game)}</b>
            </span>
            <span>
              目标{' '}
              <b>
                {game.boxes.filter((b) => level.goals.some((g) => g.x === b.x && g.y === b.y)).length}
              </b>
              /{level.goals.length}
            </span>
          </div>
          {game.won && <div className="win-banner" style={{ marginTop: 12 }}>🎉 通关！全部箱子到达目标（可撤销继续调整）</div>}
          <div className="dpad" style={{ marginTop: 14 }}>
            <button className="btn up" disabled={inputBusy} onClick={() => move('up')}>↑</button>
            <button className="btn left" disabled={inputBusy} onClick={() => move('left')}>←</button>
            <button className="btn down" disabled={inputBusy} onClick={() => move('down')}>↓</button>
            <button className="btn right" disabled={inputBusy} onClick={() => move('right')}>→</button>
          </div>
        </section>

        <aside className="side">
          <section className="panel">
            <h2 className="section-title">操作</h2>
            <div className="btn-row">
              <button className="btn" disabled={inputBusy || game.history.length === 0} onClick={doUndo}>
                撤销 (Z)
              </button>
              <button className="btn" disabled={inputBusy} onClick={doRestart}>
                重开 (R)
              </button>
              <button className="btn" onClick={() => onEdit(level.id)} disabled={inputBusy}>
                编辑
              </button>
              <button className="btn" onClick={onExit}>
                返回列表
              </button>
            </div>
            <label className="muted" style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10 }}>
              <input
                type="checkbox"
                checked={showRegion}
                onChange={(e) => setShowRegion(e.target.checked)}
              />
              高亮当前玩家可达区域（状态归并可视化）
            </label>
            <p className="muted" style={{ marginTop: 10, lineHeight: 1.6 }}>
              冰面规则：玩家在冰上仍逐格走；箱子被推入冰面后沿推力方向滑行，遇首格普通地停下，
              遇墙/边界/另一箱则停在阻挡前一格；经过冰上目标不算停。一次推动加整段滑行只算一次推动与一次撤销。
            </p>
          </section>

          <section className="panel">
            <h2 className="section-title">最少推动提示（本地求解）</h2>
            <p className="muted">
              只优化推动次数，空走不计；冰面滑行按同一规则计入一次推动。按“箱位 + 玩家可达区域”归并状态，回放会还原实际行走路线。
            </p>
            <div className="field" style={{ marginBottom: 10 }}>
              <label htmlFor="budget">状态预算（耗尽报未完成与候选，不宣称无解）</label>
              <input
                id="budget"
                type="number"
                min={1}
                max={200000}
                value={budget}
                onChange={(e) => setBudget(Math.max(1, Number(e.target.value) || 1))}
              />
            </div>
            <div className="btn-row">
              <button className="btn primary" disabled={solving || inputBusy} onClick={() => void requestHint()}>
                {solving ? '求解中…' : '请求提示'}
              </button>
            </div>
          </section>

          <section className="panel">
            <h2 className="section-title">提示历史</h2>
            {hints.length === 0 ? (
              <p className="muted">暂无提示。</p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {[...hints].reverse().map((h) => {
                  const fresh = hintIsRunnable(
                    h,
                    { ...level, player: game.player, boxes: game.boxes },
                    epoch,
                  );
                  return (
                    <div key={h.id} className={`hint-item ${fresh ? '' : 'stale'}`}>
                      <div>
                        <span className={`tag ${h.status}`}>
                          {h.status === 'solved'
                            ? `已证明最少 ${h.minPushes} 推`
                            : h.status === 'budget'
                              ? '预算耗尽·未完成'
                              : '已证明无解'}
                        </span>
                        {!fresh && <span className="tag stale" style={{ marginLeft: 6 }}>快照已变化·仅历史</span>}
                      </div>
                      <div className="muted">
                        探查 {h.exploredStates}/{h.budget} 状态 ·{' '}
                        {h.status === 'budget'
                          ? h.candidatePushes === null
                            ? '暂无候选路线（无候选不等于无解）'
                            : `候选 ${h.candidatePushes} 推`
                          : h.status === 'solved'
                            ? `路线含 ${h.steps.reduce((n, s) => n + s.walk.length + 1, 0)} 步行走`
                            : '所有可达状态均无法通关'}
                      </div>
                      <div className="btn-row">
                        <button
                          className="btn green"
                          disabled={!fresh || h.status !== 'solved' || inputBusy}
                          onClick={() => replayHint(h)}
                        >
                          {fresh ? '按提示自动回放' : '不可执行'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}
