import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as api from './api';
import { CheckinPage } from './CheckinPage';
import { EventsPage } from './EventsPage';
import { SettingsPage } from './SettingsPage';
import { toneOf } from './theme';

type Page = 'checkin' | 'events' | 'settings';

export function App() {
  const [state, setState] = useState<api.AppState | null>(null);
  /**
   * `fatal` 只用于"整个数据读不出来"，会把界面换成错误页。
   * `notice` 用于"某一次操作失败"（比如勾选时写库出错）——
   * 这两种不能让它们共用一个变量：v1.1 里勾选失败会设 err，于是整屏变成
   * 「打不开数据」，游戏列表全没了，用户以为软件崩了，其实只是那一下没写进去。
   */
  const [fatal, setFatal] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [page, setPage] = useState<Page>('checkin');
  const [gameId, setGameId] = useState<number | null>(null);

  const reload = useCallback(async () => {
    try {
      const s = await api.loadState();
      setState(s);
      setFatal(null);
      // 选中的游戏被删掉时，自动落到第一个
      setGameId((cur) => (cur && s.games.some((g) => g.id === cur) ? cur : s.games[0]?.id ?? null));
    } catch (e) {
      setFatal(String(e));
    }
  }, []);

  // 提示条自己消失，不用用户去关（它只是告知，不是需要决策的东西）
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(t);
  }, [notice]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // 换游戏 / 换页必须回到顶部：否则切过去看到的是上一屏的中段，找不到自己刚看的是哪一项。
  const bodyRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0, behavior: 'auto' });
  }, [gameId, page]);

  const game = useMemo(
    () => state?.games.find((g) => g.id === gameId) ?? null,
    [state, gameId],
  );

  const chars = useMemo(
    () => (state ? state.characters.filter((c) => c.game_id === gameId) : []),
    [state, gameId],
  );

  const items = useMemo(
    () => (state ? state.items.filter((i) => i.game_id === gameId) : []),
    [state, gameId],
  );

  /**
   * 倒计时不按游戏筛。
   *
   * v1.0 犯过一次：迁移进来 12 条倒计时，全挂在别的游戏上，倒计时页却按"当前游戏的
   * 事件"过滤 → 一条都看不见，界面还理直气壮地写「还没有倒计时」。
   * 赛季结束、维护时间这种东西是跨游戏看的，所以这里取全部，用游戏标签区分。
   */
  const allEvents = useMemo(() => state?.events ?? [], [state]);

  /**
   * 侧栏每个游戏的"今日进度"。
   * 一次遍历建索引，避免 28 个游戏各自 filter 一遍 marks（那会是 28 × 900 次比较）。
   */
  const railStats = useMemo(() => {
    const out = new Map<number, { chars: number; done: number; total: number }>();
    if (!state) return out;

    const today = api.periodKey('daily');
    const charsByGame = new Map<number, number[]>();
    for (const c of state.characters) {
      const arr = charsByGame.get(c.game_id);
      if (arr) arr.push(c.id);
      else charsByGame.set(c.game_id, [c.id]);
    }

    const dailyItems = state.items.filter((i) => i.cycle === 'daily');
    const doneSet = new Set<string>();
    for (const m of state.marks) {
      if (m.period === today) doneSet.add(`${m.item_id}:${m.character_id}`);
    }

    for (const g of state.games) {
      const chIds = charsByGame.get(g.id) ?? [];
      let done = 0;
      let total = 0;
      for (const it of dailyItems) {
        if (it.game_id !== g.id) continue;
        total += chIds.length;
        for (const cid of chIds) if (doneSet.has(`${it.id}:${cid}`)) done += 1;
      }
      out.set(g.id, { chars: chIds.length, done, total });
    }
    return out;
  }, [state]);

  if (fatal) {
    return (
      <div className="boot-err">
        <h2>打不开数据</h2>
        <p>{fatal}</p>
        <button onClick={() => void reload()}>重试</button>
      </div>
    );
  }

  if (!state) {
    return <div className="boot">正在打开打卡本…</div>;
  }

  const activeEvents = allEvents.filter(
    (e) => !e.done && (e.due_at ?? 0) > Date.now(),
  ).length;

  // 顶栏"今日"总览：跨所有游戏的每日任务进度
  let todayAll = 0;
  let todayDone = 0;
  for (const s of railStats.values()) {
    todayAll += s.total;
    todayDone += s.done;
  }

  return (
    <div className="app">
      {notice && (
        <div className="toast" onClick={() => setNotice(null)}>
          {notice}
        </div>
      )}
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">✓</span>
          <div className="brand-txt">
            <div className="brand-name">CheckDeck</div>
            <div className="brand-sub">搬砖打卡 · 到期自动归零</div>
          </div>
        </div>

        <div className="top-right">
          {todayAll > 0 && (
            <div className="today-stat" title="所有游戏的每日任务完成情况">
              <span className="ts-label">今日</span>
              <span className="ts-num">
                {todayDone}
                <i>/{todayAll}</i>
              </span>
            </div>
          )}
          <div className="today">
            {new Date().toLocaleDateString('zh-CN', {
              month: 'long',
              day: 'numeric',
              weekday: 'long',
            })}
          </div>
        </div>
      </header>

      <div className="shell">
        <aside className="rail">
          <div className="rail-hd">
            游戏<span className="rail-n">{state.games.length}</span>
          </div>

          <div className="rail-list">
            {state.games.map((g, gi) => {
              const st = railStats.get(g.id);
              const on = g.id === gameId;
              const pct = st && st.total > 0 ? Math.round((st.done / st.total) * 100) : 0;
              const full = st && st.total > 0 && st.done === st.total;
              const tone = toneOf(gi);
              return (
                <button
                  key={g.id}
                  className={`gcard ${on ? 'on' : ''} ${full ? 'full' : ''}`}
                  onClick={() => {
                    setGameId(g.id);
                    if (page === 'settings') setPage('checkin');
                  }}
                >
                  <span className="gmark" style={{ color: tone.text, background: tone.bg }}>
                    {g.name.slice(0, 1)}
                  </span>
                  <span className="gbody">
                    <span className="gname">{g.name}</span>
                    <span className="gsub">
                      {st?.chars ?? 0} 角色
                      {st && st.total > 0 ? ` · 今日 ${st.done}/${st.total}` : ' · 无每日项'}
                    </span>
                    {st && st.total > 0 && (
                      <span className="gbar">
                        <i style={{ width: `${pct}%` }} />
                      </span>
                    )}
                  </span>
                </button>
              );
            })}

            {state.games.length === 0 && (
              <div className="rail-empty">还没有游戏<br />先去设置里加一个</div>
            )}
          </div>

          <button className="rail-add" onClick={() => setPage('settings')}>
            + 添加游戏
          </button>
        </aside>

        <main className="body" ref={bodyRef}>
          {page === 'checkin' &&
            (game ? (
              <CheckinPage
                game={game}
                accounts={(state.accounts ?? []).filter((a) => a.game_id === gameId)}
                passports={(state.passports ?? []).filter((p) => p.game_id === gameId)}
                characters={chars}
                items={items}
                marks={state.marks}
                onToggle={async (itemId, charId, period, done) => {
                  // 乐观更新：先本地改，点一下立刻变色，不让等待感打断节奏。
                  setState((s) => {
                    if (!s) return s;
                    const key = (m: api.Mark) => `${m.item_id}:${m.character_id}:${m.period}`;
                    const mine = `${itemId}:${charId}:${period}`;
                    const rest = s.marks.filter((m) => key(m) !== mine);
                    return {
                      ...s,
                      marks:
                        done && period !== ''
                          ? [
                              ...rest,
                              {
                                item_id: itemId,
                                character_id: charId,
                                period,
                                done_at: Date.now(),
                              },
                            ]
                          : rest,
                    };
                  });
                  try {
                    await api.toggleMark(itemId, charId, period, done);
                  } catch (e) {
                    // 回调本身失败，界面上那一格已经被乐观更新点亮了 ——
                    // 必须 reload 回滚，否则会显示"已完成"但库里没有，明天又变回未完成。
                    setNotice(`这一下没写进去：${e}`);
                    void reload();
                  }
                }}
                onBulk={async (pairs, period, done) => {
                  // 与单击同一套乐观更新：先亮起来，写失败就整页回滚
                  setState((s) => {
                    if (!s) return s;
                    const keys = new Set(
                      pairs.map(([i, c]) => `${i}:${c}:${period}`),
                    );
                    const rest = s.marks.filter(
                      (m) => !keys.has(`${m.item_id}:${m.character_id}:${m.period}`),
                    );
                    if (!done) return { ...s, marks: rest };
                    const now = Date.now();
                    return {
                      ...s,
                      marks: [
                        ...rest,
                        ...pairs.map(([item_id, character_id]) => ({
                          item_id,
                          character_id,
                          period,
                          done_at: now,
                        })),
                      ],
                    };
                  });
                  try {
                    await api.setMarks(pairs, period, done);
                  } catch (e) {
                    setNotice(`批量勾选没写进去：${e}`);
                    void reload();
                  }
                }}
                onAddItem={() => setPage('settings')}
                onChanged={reload}
              />
            ) : (
              <div className="empty-big">
                <div className="empty-ico">◔</div>
                <h3>还没有游戏</h3>
                <p>先去「设置」添加一个你在搬砖的游戏，再给它加打卡项。</p>
                <button className="primary" onClick={() => setPage('settings')}>
                  去添加游戏
                </button>
              </div>
            ))}

          {page === 'events' && (
            <EventsPage
              events={allEvents}
              games={state.games}
              gameId={gameId}
              accounts={state.accounts ?? []}
              onChanged={reload}
              onGoSettings={() => setPage('settings')}
            />
          )}

          {page === 'settings' && <SettingsPage state={state} gameId={gameId} onChanged={reload} />}
        </main>
      </div>

      <nav className="tabs">
        <button className={page === 'checkin' ? 'on' : ''} onClick={() => setPage('checkin')}>
          <span className="tab-ico">✓</span>打卡
        </button>
        <button className={page === 'events' ? 'on' : ''} onClick={() => setPage('events')}>
          <span className="tab-ico">⏳</span>倒计时
          {activeEvents > 0 && <span className="dot">{activeEvents}</span>}
        </button>
        <button className={page === 'settings' ? 'on' : ''} onClick={() => setPage('settings')}>
          <span className="tab-ico">⚙</span>设置
        </button>
      </nav>
    </div>
  );
}
