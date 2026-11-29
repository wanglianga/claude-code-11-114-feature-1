import { useEffect, useRef } from 'react';
import type { EditorBoard, GameState, LevelData } from '../game/types';
import { posToIdx, type Pos } from '../game/dirs';
import { isGoal } from '../game/board';

export type BoardMode = 'edit' | 'play';

/**
 * 一次已算动作的可视化描述（预览与动画共用同一份数据，绝不重新计算）：
 * - phase='preview'：实体仍画在起点，叠加经过格/停点标记，供出手前看清；
 * - phase='play'：用 rAF 把玩家从 playerFrom 移到 playerTo、把箱子沿 boxPath 滑到停点。
 * boxIndex 为 -1 表示纯空走（boxPath 为空）。
 */
export interface MoveAnim {
  key: number;
  phase: 'preview' | 'play';
  playerFrom: Pos;
  playerTo: Pos;
  boxIndex: number;
  boxPath: Pos[];
}

interface BoardCanvasProps {
  mode: BoardMode;
  level: LevelData;
  state: GameState | null;
  editorBoard: EditorBoard | null;
  highlight?: Set<number> | null;
  moveAnim?: MoveAnim | null;
  blockFlash?: { pos: Pos; key: number } | null;
  onAnimEnd?: () => void;
  onCellClick?: (p: Pos) => void;
  onCellDrag?: (p: Pos) => void;
}

const COLORS = {
  bg: '#1b2330',
  floor: '#2b3648',
  floorAlt: '#2f3b50',
  ice: '#33506f',
  iceAlt: '#385878',
  iceSheen: 'rgba(190,224,255,0.28)',
  wall: '#5a6b85',
  wallTop: '#7488a6',
  goal: '#f2c14e',
  box: '#c98a4b',
  boxOnGoal: '#4caf7d',
  player: '#5db4f5',
  playerOnGoal: '#7cc7ff',
  grid: 'rgba(255,255,255,0.05)',
  highlight: 'rgba(93,180,245,0.14)',
  trail: 'rgba(93,180,245,0.4)',
  stop: '#4caf7d',
  block: 'rgba(224,108,117,0.55)',
};

/** 滑行动画每格耗时（毫秒），整段时长随轨迹长度线性增加。 */
const PLAY_PER_CELL_MS = 110;
const WALK_MS = 140;

const easeOutCubic = (t: number): number => 1 - Math.pow(1 - t, 3);

/** 沿离散格路径按总进度 t 取连续坐标（分段线性）。 */
const pointAlongPath = (path: Pos[], t: number): Pos => {
  if (path.length === 1) return { ...path[0] };
  const scaled = Math.min(t, 1) * (path.length - 1);
  const seg = Math.min(Math.floor(scaled), path.length - 2);
  const local = scaled - seg;
  const a = path[seg];
  const b = path[seg + 1];
  return { x: a.x + (b.x - a.x) * local, y: a.y + (b.y - a.y) * local };
};

/**
 * Canvas 分层渲染：底层墙/普通地/冰面与目标，占用层箱子与玩家。
 * 目标与玩家/箱子同格时叠加描边，箱移走后目标依然画在底层。
 */
export function BoardCanvas(props: BoardCanvasProps) {
  const {
    mode,
    level,
    state,
    editorBoard,
    highlight,
    moveAnim,
    blockFlash,
    onAnimEnd,
    onCellClick,
    onCellDrag,
  } = props;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef(false);
  const animEndRef = useRef(onAnimEnd);
  animEndRef.current = onAnimEnd;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const width = level.width;
    const height = level.height;
    const maxCssWidth = 640;
    const cell = Math.max(
      24,
      Math.floor(Math.min(maxCssWidth, 640) / Math.max(width, height)),
    );
    const dpr = window.devicePixelRatio || 1;
    canvas.width = cell * width * dpr;
    canvas.height = cell * height * dpr;
    canvas.style.width = `${cell * width}px`;
    canvas.style.height = `${cell * height}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const boxes = state ? state.boxes : level.boxes;
    const basePlayer = state ? state.player : level.player;

    /**
     * 绘制整盘。override 在预览/动画期间把移动中的实体钉在起点或插值位置，
     * 其余实体仍按已提交的 state 渲染；t=1 时插值位置即最终落点，与 state 无缝交接。
     */
    const draw = (override?: { player: Pos; boxOverride: Map<number, Pos> }) => {
      ctx.fillStyle = COLORS.bg;
      ctx.fillRect(0, 0, cell * width, cell * height);

      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const p: Pos = { x, y };
          const i = posToIdx(p, width);
          const px = x * cell;
          const py = y * cell;
          const cellType = level.base[i];
          const isWallCell = cellType === 'wall';
          const isIceCell = cellType === 'ice';

          if (isWallCell) {
            ctx.fillStyle = COLORS.wall;
          } else if (isIceCell) {
            ctx.fillStyle = (x + y) % 2 === 0 ? COLORS.ice : COLORS.iceAlt;
          } else {
            ctx.fillStyle = (x + y) % 2 === 0 ? COLORS.floor : COLORS.floorAlt;
          }
          ctx.fillRect(px, py, cell, cell);
          ctx.strokeStyle = COLORS.grid;
          ctx.strokeRect(px + 0.5, py + 0.5, cell - 1, cell - 1);

          if (isWallCell) {
            ctx.fillStyle = COLORS.wallTop;
            ctx.fillRect(px + 3, py + 3, cell - 6, Math.max(3, cell * 0.18));
          } else if (isIceCell) {
            drawIceSheen(ctx, px, py, cell);
          }

          // 编辑器中的编辑态标记（未提交分层前）。
          if (mode === 'edit' && editorBoard) {
            const ec = editorBoard.cells[i];
            if (ec.goal) drawGoal(ctx, px, py, cell);
            if (ec.box) drawBox(ctx, px, py, cell, ec.goal);
            if (ec.player) drawPlayer(ctx, px, py, cell, ec.goal);
            continue;
          }

          if (highlight?.has(i)) {
            ctx.fillStyle = COLORS.highlight;
            ctx.fillRect(px, py, cell, cell);
          }

          if (!isWallCell && isGoal(level, p)) {
            drawGoal(ctx, px, py, cell);
          }
        }
      }

      // 试玩态的预览轨迹与停点（动画播放期间不再叠加，避免与运动中的箱子重影）。
      if (mode !== 'edit' && moveAnim && moveAnim.phase === 'preview') {
        drawPreview(ctx, moveAnim, cell, level);
      }
      if (mode !== 'edit' && blockFlash) {
        const { pos } = blockFlash;
        if (pos.x >= 0 && pos.y >= 0 && pos.x < width && pos.y < height) {
          ctx.fillStyle = COLORS.block;
          ctx.fillRect(pos.x * cell, pos.y * cell, cell, cell);
        }
      }

      if (mode !== 'edit') {
        const playerPos = override ? override.player : basePlayer;
        boxes.forEach((b, bi) => {
          const renderAt = override?.boxOverride.get(bi) ?? b;
          drawBox(
            ctx,
            renderAt.x * cell,
            renderAt.y * cell,
            cell,
            isGoal(level, renderAt),
          );
        });
        drawPlayer(
          ctx,
          playerPos.x * cell,
          playerPos.y * cell,
          cell,
          isGoal(level, playerPos),
        );
      }
    };

    // 初次/数据变化时绘制（无动画则实体落在已提交位置）。
    if (!moveAnim || moveAnim.phase !== 'play') {
      const previewOverride =
        moveAnim?.phase === 'preview' ? buildOverride(moveAnim) : undefined;
      draw(previewOverride);
      return;
    }

    // 播放阶段：rAF 沿同一轨迹插值，动画只演示这一已算动作。
    const duration =
      moveAnim.boxIndex >= 0
        ? Math.max(PLAY_PER_CELL_MS * Math.max(1, moveAnim.boxPath.length - 1), PLAY_PER_CELL_MS)
        : WALK_MS;
    let raf = 0;
    let startTs = 0;
    const frame = (ts: number) => {
      if (!startTs) startTs = ts;
      const t = Math.min(1, (ts - startTs) / duration);
      const eased = easeOutCubic(t);
      const player =
        moveAnim.boxIndex >= 0
          ? {
              x:
                moveAnim.playerFrom.x +
                (moveAnim.playerTo.x - moveAnim.playerFrom.x) * eased,
              y:
                moveAnim.playerFrom.y +
                (moveAnim.playerTo.y - moveAnim.playerFrom.y) * eased,
            }
          : pointAlongPath([moveAnim.playerFrom, moveAnim.playerTo], eased);
      const boxOverride = new Map<number, Pos>();
      if (moveAnim.boxIndex >= 0 && moveAnim.boxPath.length > 0) {
        boxOverride.set(moveAnim.boxIndex, pointAlongPath(moveAnim.boxPath, eased));
      }
      draw({ player, boxOverride });
      if (t < 1) {
        raf = window.requestAnimationFrame(frame);
      } else {
        animEndRef.current?.();
      }
    };
    raf = window.requestAnimationFrame(frame);
    return () => window.cancelAnimationFrame(raf);
  }, [mode, level, state, editorBoard, highlight, moveAnim, blockFlash]);

  const eventToPos = (ev: React.PointerEvent<HTMLCanvasElement>): Pos | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const cell = rect.width / level.width;
    const x = Math.floor((ev.clientX - rect.left) / cell);
    const y = Math.floor((ev.clientY - rect.top) / cell);
    if (x < 0 || y < 0 || x >= level.width || y >= level.height) return null;
    return { x, y };
  };

  return (
    <canvas
      ref={canvasRef}
      className={`board-canvas ${mode}`}
      onPointerDown={(ev) => {
        const p = eventToPos(ev);
        if (!p) return;
        dragRef.current = true;
        ev.currentTarget.setPointerCapture(ev.pointerId);
        onCellClick?.(p);
      }}
      onPointerMove={(ev) => {
        if (!dragRef.current) return;
        const p = eventToPos(ev);
        if (p) onCellDrag?.(p);
      }}
      onPointerUp={() => {
        dragRef.current = false;
      }}
      role="grid"
      aria-label="推箱子棋盘"
    />
  );
}

/** 预览期把移动实体钉在起点：玩家在 playerFrom，被推箱在轨迹起点，其余不动。 */
const buildOverride = (
  anim: MoveAnim,
): { player: Pos; boxOverride: Map<number, Pos> } => {
  const boxOverride = new Map<number, Pos>();
  if (anim.boxIndex >= 0 && anim.boxPath.length > 0) {
    boxOverride.set(anim.boxIndex, { ...anim.boxPath[0] });
  }
  return { player: { ...anim.playerFrom }, boxOverride };
};

/** 预览标记：经过格画轨迹点与方向箭头，停点画醒目的空心圆环。 */
const drawPreview = (
  ctx: CanvasRenderingContext2D,
  anim: MoveAnim,
  cell: number,
  level: LevelData,
) => {
  if (anim.boxIndex >= 0) {
    const path = anim.boxPath;
    // 经过格（不含起点，起点仍是箱子当前格；不含停点，停点单独标记）。
    for (let i = 1; i < path.length - 1; i += 1) {
      const p = path[i];
      const cx = p.x * cell + cell / 2;
      const cy = p.y * cell + cell / 2;
      ctx.fillStyle = COLORS.trail;
      ctx.beginPath();
      ctx.arc(cx, cy, cell * 0.1, 0, Math.PI * 2);
      ctx.fill();
      // 滑过目标也只画轨迹点：底层目标菱形仍在，提示“经过目标不算停”。
      if (isGoal(level, p)) drawPassMark(ctx, cx, cy, cell);
    }
    // 停点：绿色空心圆环，区别于经过格。
    const stop = path[path.length - 1];
    ctx.strokeStyle = COLORS.stop;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(
      stop.x * cell + cell / 2,
      stop.y * cell + cell / 2,
      cell * 0.36,
      0,
      Math.PI * 2,
    );
    ctx.stroke();
  } else {
    // 纯空走：在玩家落点画一个淡色提示环。
    const p = anim.playerTo;
    ctx.strokeStyle = COLORS.trail;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(p.x * cell + cell / 2, p.y * cell + cell / 2, cell * 0.3, 0, Math.PI * 2);
    ctx.stroke();
  }
};

/** 滑过（冰上）目标时附加的小箭头，强调只是经过、并非停在目标上。 */
const drawPassMark = (
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  cell: number,
) => {
  ctx.fillStyle = 'rgba(242,193,78,0.9)';
  ctx.font = `bold ${Math.floor(cell * 0.3)}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('›', cx, cy + 1);
};

const drawIceSheen = (ctx: CanvasRenderingContext2D, px: number, py: number, cell: number) => {
  ctx.save();
  ctx.strokeStyle = COLORS.iceSheen;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(px + cell * 0.18, py + cell * 0.62);
  ctx.lineTo(px + cell * 0.5, py + cell * 0.3);
  ctx.moveTo(px + cell * 0.5, py + cell * 0.78);
  ctx.lineTo(px + cell * 0.82, py + cell * 0.46);
  ctx.stroke();
  ctx.restore();
};

const drawGoal = (ctx: CanvasRenderingContext2D, px: number, py: number, cell: number) => {
  const cx = px + cell / 2;
  const cy = py + cell / 2;
  const r = cell * 0.22;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(Math.PI / 4);
  ctx.fillStyle = COLORS.goal;
  ctx.fillRect(-r, -r, r * 2, r * 2);
  ctx.restore();
};

const drawBox = (
  ctx: CanvasRenderingContext2D,
  px: number,
  py: number,
  cell: number,
  onGoal: boolean,
) => {
  const pad = cell * 0.14;
  ctx.fillStyle = onGoal ? COLORS.boxOnGoal : COLORS.box;
  ctx.fillRect(px + pad, py + pad, cell - pad * 2, cell - pad * 2);
  ctx.strokeStyle = 'rgba(0,0,0,0.35)';
  ctx.lineWidth = 2;
  ctx.strokeRect(px + pad, py + pad, cell - pad * 2, cell - pad * 2);
  ctx.beginPath();
  ctx.moveTo(px + pad, py + pad);
  ctx.lineTo(px + cell - pad, py + cell - pad);
  ctx.moveTo(px + cell - pad, py + pad);
  ctx.lineTo(px + pad, py + cell - pad);
  ctx.stroke();
  if (onGoal) {
    ctx.fillStyle = '#0f2e20';
    ctx.font = `bold ${Math.floor(cell * 0.4)}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('✓', px + cell / 2, py + cell / 2 + 1);
  }
};

const drawPlayer = (
  ctx: CanvasRenderingContext2D,
  px: number,
  py: number,
  cell: number,
  onGoal: boolean,
) => {
  const cx = px + cell / 2;
  const cy = py + cell / 2;
  ctx.beginPath();
  ctx.arc(cx, cy, cell * 0.3, 0, Math.PI * 2);
  ctx.fillStyle = onGoal ? COLORS.playerOnGoal : COLORS.player;
  ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.35)';
  ctx.lineWidth = 2;
  ctx.stroke();
  // 朝向小指示。
  ctx.fillStyle = '#10314f';
  ctx.beginPath();
  ctx.arc(cx, cy - cell * 0.08, cell * 0.05, 0, Math.PI * 2);
  ctx.fill();
};
