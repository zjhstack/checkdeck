import { invoke } from '@tauri-apps/api/core';

export type Cycle = 'daily' | 'weekly' | 'monthly' | 'none';

export interface Game {
  id: number;
  name: string;
  sort: number;
}

/** 账号 = 「通行证 · 区服」组合。授权码不在这里。 */
export interface Account {
  id: number;
  game_id: number;
  /** 旧库格式：`1001 · 白银区` = 通行证号 · 区服 */
  label: string;
  note: string;
  sort: number;
  /** 月卡到期（epoch ms）；null = 没填，不能显示成"剩 0 天" */
  month_card_until: number | null;
}

/**
 * 通行证（账号本体）。
 *
 * 授权码按通行证通用 —— 同一个通行证换区服，码不变。所以 1002 下三个区服共用一份，
 * 填一次就够。这是用户明确纠正过的口径。
 */
export interface Passport {
  id: number;
  game_id: number;
  /** 通行证号，如 `1002` */
  code: string;
  auth_code: string;
  note: string;
  sort: number;
}

export interface Character {
  id: number;
  game_id: number;
  /** 所属账号；null = 未归入账号 */
  account_id: number | null;
  /** 账号文本兜底（旧数据），分组一律看 account_id */
  account: string;
  name: string;
}

export interface Item {
  id: number;
  game_id: number;
  name: string;
  cycle: Cycle;
  sort: number;
}

export interface Mark {
  item_id: number;
  character_id: number;
  period: string;
  done_at: number;
}

export interface EventRow {
  id: number;
  game_id: number | null;
  title: string;
  due_at: number | null;
  note: string;
  done: boolean;
}

export interface AppState {
  games: Game[];
  accounts: Account[];
  passports: Passport[];
  characters: Character[];
  items: Item[];
  marks: Mark[];
  events: EventRow[];
  imported: boolean;
}

export interface ImportReport {
  games: number;
  accounts: number;
  passports: number;
  characters: number;
  items: number;
  marks: number;
  events: number;
  skipped: string | null;
}

const pad = (n: number) => String(n).padStart(2, '0');

export const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/**
 * ISO 周键：2026-W49。
 *
 * 必须与 BrickDeck 真库 task_completions.cycle_key 一致 —— 迁移过来的
 * 1459 条历史记录才认得出来是"哪一周"。用 ISO 8601（周一为首日、
 * 跨年周归属上一个/下一个年份），和数据库里的历史键逐条对齐过。
 */
export function isoWeekKey(d: Date): string {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${pad(week)}`;
}

/**
 * 某周期在给定日期下的"当前键"。
 * 换天/换周/换月，键就变 → 旧的完成记录自然读不到 → 界面全部回到未完成。
 * 这就是"自动重置"，不需要任何定时任务，也不会因为关机漏跑。
 */
export function periodKey(cycle: Cycle, d: Date = new Date()): string {
  switch (cycle) {
    case 'daily':
      return ymd(d);
    case 'weekly':
      return isoWeekKey(d);
    case 'monthly':
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
    default:
      return 'once';
  }
}

/** 周期的中文名与排序权重 */
export const CYCLE_LABEL: Record<Cycle, string> = {
  daily: '每日',
  weekly: '每周',
  monthly: '每月',
  none: '长期',
};

export const CYCLE_ORDER: Cycle[] = ['daily', 'weekly', 'monthly', 'none'];

/** 按自然日算剩余天数：今天到期 = 0，明天 = 1，昨天 = -1 */
export function daysLeft(due: number): number {
  const now = new Date();
  const d = new Date(due);
  const a = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const b = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.round((b - a) / 86400000);
}

export function fmtDate(ms: number): string {
  return ymd(new Date(ms));
}

/** 月卡/事件统一的紧迫度色阶 */
export function urgency(d: number, done = false): string {
  if (done || d < 0) return 'gray';
  if (d <= 3) return 'red';
  if (d <= 7) return 'amber';
  return 'cyan';
}

// ───────────── IPC ─────────────

export const loadState = () => invoke<AppState>('load_state');

export const toggleMark = (itemId: number, characterId: number, period: string, done: boolean) =>
  invoke('toggle_mark', { itemId, characterId, period, done });

/** 批量勾选：pairs = [打卡项 id, 角色 id][]，后端一次事务写完 */
export const setMarks = (pairs: [number, number][], period: string, done: boolean) =>
  invoke<number>('set_marks', { pairs, period, done });

/** null = 清除月卡到期日 */
export const setMonthCard = (accountId: number, dueAt: number | null) =>
  invoke('set_month_card', { id: accountId, dueAt });

export const addGame = (name: string) => invoke<number>('add_game', { name });
export const renameGame = (id: number, name: string) => invoke('rename_game', { id, name });
export const deleteGame = (id: number) => invoke('delete_game', { id });

export const addAccount = (gameId: number, label: string) =>
  invoke<number>('add_account', { gameId, label });
export const updateAccount = (id: number, label: string, note: string) =>
  invoke('update_account', { id, label, note });
export const updatePassport = (id: number, authCode: string, note: string) =>
  invoke('update_passport', { id, authCode, note });
export const deleteAccount = (id: number) => invoke('delete_account', { id });

export const addCharacter = (gameId: number, name: string, account?: string) =>
  invoke<number>('add_character', { gameId, name, account: account ?? null });
/** 改角色名 + 所属账号（accountId=null 表示放回「未分账号」）。 */
export const updateCharacter = (id: number, name: string, accountId: number | null) =>
  invoke('update_character', { id, name, accountId });
export const renameCharacter = (id: number, name: string) => invoke('rename_character', { id, name });
export const deleteCharacter = (id: number) => invoke('delete_character', { id });

export const addItem = (gameId: number, name: string, cycle: Cycle) =>
  invoke<number>('add_item', { gameId, name, cycle });
/** 返回被清掉的历史勾选条数：改周期会让旧周期的记录变成查不到的僵尸，后端会顺手清掉 */
export const updateItem = (id: number, name: string, cycle: Cycle) =>
  invoke<number>('update_item', { id, name, cycle });
export const deleteItem = (id: number) => invoke('delete_item', { id });

export const addEvent = (title: string, dueAt: number | null, note?: string, gameId?: number | null) =>
  invoke<number>('add_event', { title, dueAt, note: note ?? null, gameId: gameId ?? null });
export const updateEvent = (id: number, title: string, dueAt: number | null, note?: string) =>
  invoke('update_event', { id, title, dueAt, note: note ?? null });
export const toggleEvent = (id: number, done: boolean) => invoke('toggle_event', { id, done });
export const deleteEvent = (id: number) => invoke('delete_event', { id });

export const importFromBrickDeck = () => invoke<ImportReport>('import_from_brickdeck');
export const importAvailable = () => invoke<boolean>('import_available');
