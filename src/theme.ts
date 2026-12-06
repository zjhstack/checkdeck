/**
 * 角色配色。
 *
 * 为什么要给每个角色固定一种颜色：诛仙世界一个游戏 18 个角色，如果全是一个灰样，
 * 眼睛根本没法在一屏里快速找到"我这只是哪个号"。固定色 = 可记忆的指纹。
 *
 * 入参是「角色在本游戏内的序号」而不是数据库 id —— 按 id 取模会撞色，
 * 实测 18 个号里有 11 个落到紫色，比全灰还难看。序号循环保证相邻必不同色。
 */

export interface Tone {
  /** 主色相 */
  h: number;
  /** 未选中时的文字色 */
  text: string;
  /** 未选中时的底色 */
  bg: string;
  /** 未选中时的描边 */
  line: string;
  /** 选中时的填充渐变 */
  fill: string;
  /** 选中时的文字色（深色压在高亮底上） */
  on: string;
  /** 选中时的光晕 */
  glow: string;
}

const HUES = [187, 262, 152, 36, 330, 214, 96, 12];

export function toneOf(index: number): Tone {
  const h = HUES[Math.abs(index) % HUES.length];
  return {
    h,
    text: `hsl(${h} 82% 76%)`,
    bg: `hsl(${h} 62% 50% / 0.17)`,
    line: `hsl(${h} 68% 62% / 0.34)`,
    fill: `linear-gradient(135deg, hsl(${h} 82% 60%), hsl(${(h + 18) % 360} 84% 70%))`,
    on: `hsl(${h} 64% 10%)`,
    glow: `0 4px 16px hsl(${h} 84% 58% / 0.34)`,
  };
}

/** 装饰用：周期色 */
export const CYCLE_TONE: Record<string, { c: string; soft: string }> = {
  daily: { c: 'hsl(187 88% 62%)', soft: 'hsl(187 88% 62% / 0.12)' },
  weekly: { c: 'hsl(262 88% 74%)', soft: 'hsl(262 88% 74% / 0.13)' },
  monthly: { c: 'hsl(38 92% 64%)', soft: 'hsl(38 92% 64% / 0.13)' },
  none: { c: 'hsl(215 24% 62%)', soft: 'hsl(215 24% 62% / 0.12)' },
};
