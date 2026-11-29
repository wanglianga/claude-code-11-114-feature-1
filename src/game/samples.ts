import { boardToLevel, parseAscii } from './editor';
import type { LevelData } from './types';

/**
 * 内置样例（字符格式，提交时同样经过校验与外围补墙）：
 * - 入门：直线两推；
 * - 绕箱背：玩家被短墙隔开，必须绕行到箱子另一侧才能推箱，检验空走路线还原；
 * - 双箱：两个箱子两个目标；
 * - 封闭目标：目标在墙后，用于演示“已证明无解”；
 * - 封走廊：推动箱子可封住走廊口，检验旧可达区域失效；
 * - 冰道：箱入冰一路滑到首格普通地目标；
 * - 贴墙冰：箱在冰上滑行，被外墙挡停在冰面目标格；
 * - 冰双箱：一箱走冰道、一箱普通推动，混合求解。
 * 冰面字符：I 冰面，% 冰面上的目标，E 冰面上的箱子。
 */

const SAMPLE_ASCII: Record<string, string[]> = {
  starter: ['#######', '#     #', '# @$ .#', '#     #', '#######'],
  around: [
    '#########',
    '#       #',
    '#  $ .  #',
    '#  ###  #',
    '#  @    #',
    '#       #',
    '#########',
  ],
  twin: [
    '##########',
    '#        #',
    '# $  .   #',
    '# @   .$ #',
    '#        #',
    '##########',
  ],
  sealed: ['########', '#@$  #.#', '########'],
  corridor: [
    '###########',
    '#   #     #',
    '# $ #   . #',
    '#   #     #',
    '#         #',
    '#   #     #',
    '# @ #     #',
    '###########',
  ],
  // 玩家(2,1) 箱(3,1)，冰面 4-6，普通地目标在 7：一推入冰，滑过整段冰道停在目标。
  iceLane: ['#############', '# @$III.    #', '#############'],
  // 目标在冰面(7,1)且紧邻外墙(8,1)：箱滑行到目标格后被墙挡停，正好停在冰上目标。
  iceWall: ['#########', '# @$III%#', '#########'],
  // 双箱：A 箱走冰道停到普通地目标 7；B 箱(10)普通推两格到目标 12。
  iceTwin: [
    '################',
    '#              #',
    '# @$III.  $ .  #',
    '#              #',
    '################',
  ],
};

export interface SampleMeta {
  key: string;
  name: string;
  description: string;
}

export const SAMPLE_META: SampleMeta[] = [
  { key: 'starter', name: '样例·入门', description: '直线推动两次即通关' },
  { key: 'around', name: '样例·绕箱背', description: '必须绕行到箱后才能推箱' },
  { key: 'twin', name: '样例·双箱', description: '两个箱子与两个目标' },
  { key: 'sealed', name: '样例·封闭目标', description: '目标在墙后，可证明无解' },
  { key: 'corridor', name: '样例·封走廊', description: '推箱可封死走廊，旧区域失效' },
  { key: 'iceLane', name: '样例·冰道滑行', description: '箱入冰一路滑到普通地目标，一推通关' },
  { key: 'iceWall', name: '样例·贴墙冰停', description: '冰上目标紧邻墙，箱被挡停在目标格' },
  { key: 'iceTwin', name: '样例·冰双箱', description: '一箱走冰道、一箱普通推动' },
];

export const buildSampleLevel = (key: string): LevelData => {
  const rows = SAMPLE_ASCII[key];
  if (!rows) throw new Error(`未知样例：${key}`);
  const meta = SAMPLE_META.find((m) => m.key === key)!;
  const board = parseAscii(rows);
  return boardToLevel(board, meta.name, `sample_${key}`, 0);
};
