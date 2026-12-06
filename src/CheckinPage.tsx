import { Fragment, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import * as api from './api';
import { Modal } from './Modal';
import { CYCLE_TONE, toneOf } from './theme';

interface Props {
  game: api.Game;
  accounts: api.Account[];
  passports: api.Passport[];
  characters: api.Character[];
  items: api.Item[];
  marks: api.Mark[];
  onToggle: (itemId: number, charId: number, period: string, done: boolean) => void;
  /** 批量勾选，和单击共用同一份乐观更新 / 失败回滚 */
  onBulk: (pairs: [number, number][], period: string, done: boolean) => void;
  onAddItem: () => void;
  /** 账号信息改完后重新拉一次数据 */
  onChanged: () => Promise<void> | void;
}

/** 一圈进度环：完成度用渐变描边，中间放百分比 */
function Ring({ pct, done, total }: { pct: number; done: number; total: number }) {
  const R = 32;
  const C = 2 * Math.PI * R;
  return (
    <div className="ring" title={`${done}/${total}`}>
      <svg viewBox="0 0 80 80" width="80" height="80">
        <defs>
          <linearGradient id="ringG" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="hsl(187 88% 62%)" />
            <stop offset="100%" stopColor="hsl(262 88% 74%)" />
          </linearGradient>
        </defs>
        <circle cx="40" cy="40" r={R} fill="none" stroke="hsl(215 30% 70% / 0.13)" strokeWidth="7" />
        <circle
          cx="40"
          cy="40"
          r={R}
          fill="none"
          stroke="url(#ringG)"
          strokeWidth="7"
          strokeLinecap="round"
          strokeDasharray={`${(pct / 100) * C} ${C}`}
          transform="rotate(-90 40 40)"
          style={{ transition: 'stroke-dasharray 0.38s cubic-bezier(0.4,0,0.2,1)' }}
        />
        {/* 0% 时弧长是 0，整圈会变成一片灰 —— 点一个小起点，看得出"环在这儿，只是还没开始" */}
        {pct === 0 && <circle cx="40" cy="8" r="3" fill="url(#ringG)" />}
      </svg>
      <div className="ring-txt">
        <b>{pct}</b>
        <span>%</span>
      </div>
    </div>
  );
}

interface ServerRow {
  key: string;
  accountId: number | null;
  /** 区服名（label 后半段）；没有就空字符串 */
  server: string;
  label: string;
  note: string;
  chars: api.Character[];
}

interface PassportGroup {
  key: string;
  /** 通行证 id；未归入通行证时为 null */
  passportId: number | null;
  /** 通行证号 */
  code: string;
  auth: string;
  note: string;
  servers: ServerRow[];
}

export function CheckinPage({
  game,
  accounts,
  passports,
  characters,
  items,
  marks,
  onToggle,
  onBulk,
  onAddItem,
  onChanged,
}: Props) {
  // 本游戏实际拥有的周期（不显示空页签）
  const cycles = useMemo(() => {
    const set = new Set(items.map((i) => i.cycle));
    return api.CYCLE_ORDER.filter((c) => set.has(c));
  }, [items]);

  const [cycle, setCycle] = useState<api.Cycle | null>(null);
  const activeCycle: api.Cycle = cycle && cycles.includes(cycle) ? cycle : cycles[0] ?? 'daily';

  const period = api.periodKey(activeCycle);
  const shown = useMemo(
    () => items.filter((i) => i.cycle === activeCycle),
    [items, activeCycle],
  );

  // 该周期的完成集合：只用一次遍历建立索引，避免每个格子都 filter 一遍
  const doneSet = useMemo(() => {
    const s = new Set<string>();
    for (const m of marks) {
      if (m.period === period) s.add(`${m.item_id}:${m.character_id}`);
    }
    return s;
  }, [marks, period]);

  /**
   * 两层分组：通行证 → 区服 → 角色。
   *
   * 授权码按通行证通用（换区服不变），所以第一层必须是通行证；
   * 区服是第二层，因为「1002 有三个区，我要知道这角色在哪个区」。
   * 归不到通行证的角色不隐藏，放进「未分账号」，宁可多一组也不丢人。
   */
  const groups = useMemo<PassportGroup[]>(() => {
    const acctById = new Map(accounts.map((a) => [a.id, a]));
    const passByCode = new Map(passports.map((p) => [p.code, p]));
    const out: PassportGroup[] = [];
    const byKey = new Map<string, PassportGroup>();

    for (const ch of characters) {
      const a = ch.account_id !== null ? acctById.get(ch.account_id) : undefined;
      const label = (a?.label ?? ch.account ?? '').trim();
      const parts = label.split('·').map((s) => s.trim()).filter(Boolean);
      const code = parts[0] ?? '';
      const pass = code ? passByCode.get(code) : undefined;

      const gKey = pass ? `p${pass.id}` : code ? `pc:${code}` : 'none';
      let g = byKey.get(gKey);
      if (!g) {
        g = {
          key: gKey,
          passportId: pass?.id ?? null,
          code: code || '未分账号',
          auth: pass?.auth_code ?? '',
          note: pass?.note ?? '',
          servers: [],
        };
        byKey.set(gKey, g);
        out.push(g);
      }

      const sKey = a ? `a${a.id}` : label ? `l:${label}` : 'none';
      let s = g.servers.find((x) => x.key === sKey);
      if (!s) {
        s = {
          key: sKey,
          accountId: a?.id ?? null,
          server: parts[1] ?? '',
          label,
          note: a?.note ?? '',
          chars: [],
        };
        g.servers.push(s);
      }
      s.chars.push(ch);
    }

    // 「未分账号」永远排最后
    out.sort((x, y) => Number(x.key === 'none') - Number(y.key === 'none'));
    return out;
  }, [characters, accounts, passports]);

  // 角色在整局里的序号 → 固定色相。跨组连续取色，保证 6 个账号的颜色也不重复。
  const toneIndex = useMemo(() => {
    const m = new Map<number, number>();
    characters.forEach((c, i) => m.set(c.id, i));
    return m;
  }, [characters]);

  const totals = useMemo(() => {
    const total = shown.length * characters.length;
    let done = 0;
    for (const it of shown) {
      for (const ch of characters) {
        if (doneSet.has(`${it.id}:${ch.id}`)) done += 1;
      }
    }
    return { total, done };
  }, [shown, characters, doneSet]);

  const [copied, setCopied] = useState<string | null>(null);
  // 打卡页直接改授权码：用户是在勾选的时候才发现"这号的码还没填"，
  // 让他为此专门跑一趟设置页是多一步没必要的路。
  const [editPass, setEditPass] = useState<api.Passport | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  /** 月卡直接在这里改：看到"还剩 2 天"时发现记错了，不用跑一趟设置页 */
  const [editAcct, setEditAcct] = useState<api.Account | null>(null);

  if (items.length === 0) {
    return (
      <div className="empty-big">
        <div className="empty-ico">◔</div>
        <h3>{game.name} 还没有打卡项</h3>
        <p>加几项你每天 / 每周要做的事，比如「日常副本」「周常世界首领」。</p>
        <button className="primary" onClick={onAddItem}>
          去添加打卡项
        </button>
      </div>
    );
  }

  if (characters.length === 0) {
    return (
      <div className="empty-big">
        <div className="empty-ico">◔</div>
        <h3>{game.name} 还没有角色</h3>
        <p>先加账号和角色，打卡才知道是「谁」完成了。</p>
        <button className="primary" onClick={onAddItem}>
          去设置里加角色
        </button>
      </div>
    );
  }

  const pct = totals.total === 0 ? 0 : Math.round((totals.done / totals.total) * 100);
  const ct = CYCLE_TONE[activeCycle];

  /**
   * 批量只在本区服内生效 —— 用户要的是「当前通行证当前区服的这几个角色」，
   * 不是全库 192 个角色。跨区服全选会把别的号的记录一起改掉，不可接受。
   *
   * 横向（整行）：一个角色 × 当前周期全部打卡项（角色旁 ⇢，只在第一张卡出现）
   * 竖向（整列）：一个打卡项 × 本区服全部角色（区服行尾的 n/m 数字按钮）
   */
  const rowPairs = (chId: number): [number, number][] => shown.map((it) => [it.id, chId]);
  const rowDone = (chId: number) =>
    shown.length > 0 && shown.every((it) => doneSet.has(`${it.id}:${chId}`));

  /** 竖向：本区服这一列（角色少于 2 个时没有"列"可谈，直接按单格处理） */
  const colPairs = (itemId: number, chars: api.Character[]): [number, number][] =>
    chars.map((ch) => [itemId, ch.id]);

  const mcOf = (s: ServerRow) =>
    s.accountId === null ? null : accounts.find((a) => a.id === s.accountId) ?? null;

  const copyAuth = (g: PassportGroup) => {
    void navigator.clipboard
      .writeText(g.auth)
      .then(() => {
        setCopied(g.key);
        window.setTimeout(() => setCopied((c) => (c === g.key ? null : c)), 1400);
      })
      .catch(() => setCopied(null));
  };

  const savePass = async () => {
    if (!editPass) return;
    setSaving(true);
    setSaveErr(null);
    try {
      await api.updatePassport(editPass.id, editPass.auth_code, editPass.note);
      setEditPass(null);
      await onChanged();
    } catch (e) {
      setSaveErr(String(e));
    } finally {
      setSaving(false);
    }
  };

  const saveAcct = async () => {
    if (!editAcct) return;
    setSaving(true);
    setSaveErr(null);
    try {
      await api.setMonthCard(editAcct.id, editAcct.month_card_until);
      setEditAcct(null);
      await onChanged();
    } catch (e) {
      setSaveErr(String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="checkin">
      <section className="hero">
        <div className="hero-main">
          <div className="hero-kicker">
            <span className="kicker-dot" style={{ background: ct.c }} />
            {api.CYCLE_LABEL[activeCycle]}任务 · {accounts.length} 账号 · {characters.length} 角色
          </div>
          <h1 className="hero-title">{game.name}</h1>
          <div className="cycle-tabs">
            {cycles.map((c) => (
              <button
                key={c}
                className={`cycle ${c === activeCycle ? 'on' : ''}`}
                onClick={() => setCycle(c)}
                style={c === activeCycle ? { color: CYCLE_TONE[c].c } : undefined}
              >
                {api.CYCLE_LABEL[c]}
              </button>
            ))}
          </div>
        </div>

        <div className="hero-side">
          <Ring pct={pct} done={totals.done} total={totals.total} />
          <div className="hero-count">
            <b>{totals.done}</b>
            <span>/{totals.total}</span>
          </div>
        </div>
      </section>

      <div className="hint-line">
        {activeCycle === 'daily' && '每天 0 点自动归零'}
        {activeCycle === 'weekly' && '每周一自动归零（ISO 周）'}
        {activeCycle === 'monthly' && '每月 1 日自动归零'}
        {activeCycle === 'none' && '长期项，不自动重置'}
        <span className="hint-sep">·</span>
        当前周期 <code>{period}</code>
      </div>

      <div className="bulkbar">
        <span className="bb-label">批量</span>
        <span className="bb-tip">
          <b className="bb-key">行</b> 角色整行 —— 该角色在当前周期的全部 {shown.length} 项
          <span className="hint-sep">·</span>
          <b className="bb-key">n/m ▾</b> 区服整列 —— 点区服行尾的数字，只勾<b>本区服</b>这几个角色
          <span className="hint-sep">·</span>
          不会动别的账号和别的区
        </span>
      </div>

      <div className="cards">
        {shown.map((it, idx) => {
          let doneHere = 0;
          for (const ch of characters) {
            if (doneSet.has(`${it.id}:${ch.id}`)) doneHere += 1;
          }
          const allDone = characters.length > 0 && doneHere === characters.length;

          return (
            <section
              key={it.id}
              className={`card ${allDone ? 'done' : ''}`}
              style={{ ['--accent' as string]: CYCLE_TONE[it.cycle].c }}
            >
              <i className="card-edge" />
              <div className="card-hd">
                <span className="cno">{String(idx + 1).padStart(2, '0')}</span>
                <span className="cname">{it.name}</span>
                {allDone && <span className="badge">已完成</span>}
                <div className="cprog" title={`整项（本游戏全部 ${characters.length} 个角色） ${doneHere}/${characters.length}`}>
                  <i
                    style={{
                      width: `${
                        characters.length === 0 ? 0 : (doneHere / characters.length) * 100
                      }%`,
                    }}
                  />
                </div>
                <span className="ccount">
                  <b>{doneHere}</b>/{characters.length}
                </span>
              </div>

              <div className="pgroups">
                {groups.map((g) => (
                  <div className="pgroup" key={g.key}>
                    {/* 列 1-2 只在第一行出现：通行证号 + 授权码（换区服通用，所以只写一次） */}
                    <span className="pp-code" style={{ gridColumn: 1, gridRow: 1 }} title={g.note || undefined}>
                      {g.code}
                    </span>
                    <span className="pp-key-cell" style={{ gridColumn: 2, gridRow: 1 }}>
                      {g.passportId !== null &&
                        (g.auth ? (
                          <button
                            className={`pp-key ${copied === g.key ? 'ok' : ''}`}
                            title={`授权码 ${g.auth}（点击复制 · 换区服通用）`}
                            onClick={() => copyAuth(g)}
                          >
                            {copied === g.key ? '已复制' : '授权码'}
                          </button>
                        ) : (
                          <button
                            className="pp-key empty"
                            title="这个通行证还没填授权码，点击填写"
                            onClick={() => {
                              const p = passports.find((x) => x.id === g.passportId);
                              if (p) {
                                setSaveErr(null);
                                setEditPass(p);
                              }
                            }}
                          >
                            填授权码
                          </button>
                        ))}
                    </span>

                    {g.servers.map((s, si) => {
                      let sDone = 0;
                      for (const ch of s.chars) {
                        if (doneSet.has(`${it.id}:${ch.id}`)) sDone += 1;
                      }
                      const sFull = s.chars.length > 0 && sDone === s.chars.length;
                      return (
                        <Fragment key={s.key}>
                          <span
                            className="srv-name"
                            style={{ gridColumn: 3, gridRow: si + 1 }}
                            title={s.label}
                          >
                            {s.server || '未分区'}
                          </span>
                          <div className="acct-chars" style={{ gridColumn: 4, gridRow: si + 1 }}>
                            {s.chars.map((ch) => {
                              const on = doneSet.has(`${it.id}:${ch.id}`);
                              const tone = toneOf(toneIndex.get(ch.id) ?? 0);
                              const rowOn = rowDone(ch.id);
                              return (
                                <span className="char-slot" key={ch.id}>
                                  <button
                                    className={`char ${on ? 'on' : ''}`}
                                    title={ch.account ? `${ch.name} · ${ch.account}` : ch.name}
                                    onClick={() => onToggle(it.id, ch.id, period, !on)}
                                    style={
                                      {
                                        '--tc': tone.text,
                                        '--tb': tone.bg,
                                        '--tl': tone.line,
                                        '--tf': tone.fill,
                                        '--to': tone.on,
                                        '--tg': tone.glow,
                                      } as CSSProperties
                                    }
                                  >
                                    <i className="cbox">{on ? '✓' : ''}</i>
                                    <span className="cname-s">{ch.name}</span>
                                  </button>
                                  {/* 整行入口只在第一张卡出现：下面几张卡重复同一个按钮
                                      只会把角色挤成两行，并不会多一种功能 */}
                                  {idx === 0 && (
                                    <button
                                      className={`row-all ${rowOn ? 'on' : ''}`}
                                      title={`${rowOn ? '取消' : '勾选'}「${ch.name}」在当前周期的全部 ${shown.length} 项（整个角色一行）`}
                                      onClick={() => onBulk(rowPairs(ch.id), period, !rowOn)}
                                    >
                                      行
                                    </button>
                                  )}
                                </span>
                              );
                            })}
                          </div>
                          {s.chars.length > 1 ? (
                            <button
                              className={`srv-stat ${sFull ? 'full' : sDone > 0 ? 'half' : ''}`}
                              style={{ gridColumn: 5, gridRow: si + 1 }}
                              title={`${sFull ? '取消' : '勾选'}「${it.name}」在本区服（${s.label || '未分区'}）的 ${s.chars.length} 个角色 —— 只动本区服，不动别的账号和区`}
                              onClick={() => onBulk(colPairs(it.id, s.chars), period, !sFull)}
                            >
                              {sDone}/{s.chars.length}
                              <span className="caret">{sFull ? '✓' : '▾'}</span>
                            </button>
                          ) : (
                            <span
                              className={`srv-stat-static ${sFull ? 'full' : ''}`}
                              style={{ gridColumn: 5, gridRow: si + 1 }}
                              title={`这个区服只有 ${s.chars.length} 个角色，直接点角色即可`}
                            >
                              {sDone}/{s.chars.length}
                            </span>
                          )}
                          {(() => {
                            const a = mcOf(s);
                            if (!a) return null;
                            if (a.month_card_until === null) {
                              // 只在第一张卡给入口；没填就是没填，不显示"0 天"
                              return idx === 0 ? (
                                <button
                                  key={`mc-add-${a.id}`}
                                  className="mc-mini add"
                                  style={{ gridColumn: 6, gridRow: si + 1 }}
                                  title={`${a.label} 还没登记月卡到期日（点击登记）`}
                                  onClick={() => {
                                    setSaveErr(null);
                                    setEditAcct(a);
                                  }}
                                >
                                  ＋月卡
                                </button>
                              ) : null;
                            }
                            const d = api.daysLeft(a.month_card_until);
                            return (
                              <button
                                key={`mc-${a.id}`}
                                className={`mc-mini ${api.urgency(d)}`}
                                style={{ gridColumn: 6, gridRow: si + 1 }}
                                title={`${a.label} 月卡 ${api.fmtDate(a.month_card_until)}，${d < 0 ? '已到期' : `剩 ${d} 天`}（点击修改）`}
                                onClick={() => {
                                  setSaveErr(null);
                                  setEditAcct(a);
                                }}
                              >
                                {d < 0 ? '过期' : `${d}天`}
                              </button>
                            );
                          })()}
                        </Fragment>
                      );
                    })}
                  </div>
                ))}
              </div>
            </section>
          );
        })}
      </div>

      <button className="add-line" onClick={onAddItem}>
        + 添加打卡项
      </button>

      {editPass && (
        <Modal
          title={`通行证 ${editPass.code} · 授权码`}
          desc="授权码按通行证通用，换哪个区服都是这一串。填一次，这个通行证下所有区服的角色都能看到。"
          busy={saving}
          onCancel={() => setEditPass(null)}
          onOk={() => void savePass()}
        >
          <label>
            <span>授权码</span>
            <input
              autoFocus
              value={editPass.auth_code}
              placeholder="粘贴授权码"
              onChange={(e) => setEditPass({ ...editPass, auth_code: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void savePass();
              }}
            />
          </label>

          <label>
            <span>备注（选填）</span>
            <input
              value={editPass.note}
              placeholder="如：通行证 1002，同账号另有区服…"
              onChange={(e) => setEditPass({ ...editPass, note: e.target.value })}
            />
          </label>

          {saveErr && <div className="form-err">{saveErr}</div>}
        </Modal>
      )}

      {editAcct && (
        <Modal
          title={`${editAcct.label} · 月卡`}
          desc="月卡按区服各自到期。清空日期再保存 = 取消登记，不会显示成「剩 0 天」。"
          busy={saving}
          onCancel={() => setEditAcct(null)}
          onOk={() => void saveAcct()}
        >
          <label>
            <span>到期日</span>
            <input
              autoFocus
              type="date"
              value={
                editAcct.month_card_until === null
                  ? ''
                  : api.fmtDate(editAcct.month_card_until)
              }
              onChange={(e) => {
                const v = e.target.value;
                const due = v ? new Date(`${v}T23:59:59`).getTime() : null;
                setEditAcct({
                  ...editAcct,
                  month_card_until: due !== null && Number.isNaN(due) ? null : due,
                });
              }}
            />
          </label>
          {saveErr && <div className="form-err">{saveErr}</div>}
        </Modal>
      )}
    </div>
  );
}
