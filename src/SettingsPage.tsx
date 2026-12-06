import { useMemo, useState } from 'react';
import * as api from './api';
import { Modal } from './Modal';

interface Props {
  state: api.AppState;
  gameId: number | null;
  onChanged: () => Promise<void> | void;
}

/**
 * 编辑中的实体。
 *
 * 打卡项要带 `oldCycle` 和 `marks`：改周期会让旧周期的勾选记录变成查不到的僵尸，
 * 所以必须在用户按下保存**之前**就告诉他"会清掉 N 条"，而不是事后发个 toast 通知。
 */
type EditDraft =
  | { kind: 'game'; id: number; name: string }
  | { kind: 'char'; id: number; name: string; accountId: number | null }
  | {
      kind: 'item';
      id: number;
      name: string;
      cycle: api.Cycle;
      oldCycle: api.Cycle;
      marks: number;
    };

interface ConfirmSpec {
  title: string;
  desc: string;
  okText: string;
  okMsg: string;
  run: () => Promise<unknown>;
}

export function SettingsPage({ state, gameId, onChanged }: Props) {
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [newGame, setNewGame] = useState('');
  const [charQuery, setCharQuery] = useState('');
  const [newChar, setNewChar] = useState('');
  const [newCharAcctId, setNewCharAcctId] = useState('');
  const [newItem, setNewItem] = useState('');
  const [newItemCycle, setNewItemCycle] = useState<api.Cycle>('daily');
  const [newAcct, setNewAcct] = useState('');
  const [acctDraft, setAcctDraft] = useState<api.Account | null>(null);
  const [mcDraft, setMcDraft] = useState<api.Account | null>(null);
  const [passDraft, setPassDraft] = useState<api.Passport | null>(null);
  const [edit, setEdit] = useState<EditDraft | null>(null);
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(null);

  const game = state.games.find((g) => g.id === gameId) ?? null;
  const gameAccounts = useMemo(
    () => (state.accounts ?? []).filter((a) => a.game_id === gameId),
    [state.accounts, gameId],
  );
  const gamePassports = useMemo(
    () => (state.passports ?? []).filter((p) => p.game_id === gameId),
    [state.passports, gameId],
  );
  const chars = useMemo(
    () => state.characters.filter((c) => c.game_id === gameId),
    [state.characters, gameId],
  );
  const shownChars = useMemo(() => {
    const q = charQuery.trim().toLowerCase();
    if (!q) return chars;
    return chars.filter(
      (c) => c.name.toLowerCase().includes(q) || c.account.toLowerCase().includes(q),
    );
  }, [chars, charQuery]);
  const items = useMemo(
    () => state.items.filter((i) => i.game_id === gameId),
    [state.items, gameId],
  );

  /** 某个打卡项名下的历史勾选条数（用在"改周期会清掉 N 条"的提示里） */
  const marksOf = (itemId: number) => state.marks.reduce((n, m) => n + (m.item_id === itemId ? 1 : 0), 0);
  /** 某个账号下的角色数 */
  const charsOfAccount = (acctId: number) =>
    state.characters.reduce((n, c) => n + (c.account_id === acctId ? 1 : 0), 0);

  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      await onChanged();
      if (ok) setMsg(ok);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  /** 确认框点"确定"：执行、关框、报结果；失败留在框里显示原因，不静默吞掉 */
  const doConfirm = async () => {
    if (!confirm) return;
    setBusy(true);
    setErr(null);
    try {
      await confirm.run();
      await onChanged();
      setMsg(confirm.okMsg);
      setConfirm(null);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async () => {
    if (!edit) return;
    setBusy(true);
    setErr(null);
    try {
      if (edit.kind === 'game') {
        await api.renameGame(edit.id, edit.name.trim());
        setMsg('已重命名游戏');
      } else if (edit.kind === 'char') {
        await api.updateCharacter(edit.id, edit.name.trim(), edit.accountId);
        setMsg('已保存角色');
      } else {
        const cleared = await api.updateItem(edit.id, edit.name.trim(), edit.cycle);
        setMsg(
          cleared > 0
            ? `已保存；周期变了，清掉 ${cleared} 条旧周期的勾选记录`
            : '已保存',
        );
      }
      setEdit(null);
      await onChanged();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings">
      {msg && <div className="banner ok">{msg}</div>}
      {err && <div className="banner bad">{err}</div>}

      {/* ───── 迁移 ───── */}
      <section className="panel">
        <h3>从 BrickDeck 迁移</h3>
        {state.imported ? (
          <p className="muted">
            已迁移完成：游戏 {state.games.length} · 通行证 {state.passports?.length ?? 0} · 区服账号{' '}
            {state.accounts?.length ?? 0} · 角色 {state.characters.length} · 打卡项 {state.items.length}{' '}
            · 历史记录 {state.marks.length} · 事件 {state.events.length}
            <br />
            迁移只读旧库、不改它，两个程序可以并存。
          </p>
        ) : (
          <>
            <p className="muted">把旧软件里的游戏、角色、打卡项与历史记录一次性搬过来。</p>
            <button
              className="primary"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const r = await api.importFromBrickDeck();
                  setMsg(
                    r.skipped
                      ? `未迁移：${r.skipped}`
                      : `已迁移：游戏 ${r.games} · 角色 ${r.characters} · 打卡项 ${r.items} · 历史 ${r.marks} · 事件 ${r.events}`,
                  );
                })
              }
            >
              开始迁移
            </button>
          </>
        )}
      </section>

      {/* ───── 通行证与授权码（当前游戏） ───── */}
      {game && (
        <section className="panel">
          <h3>
            通行证与授权码 · {game.name}
            <span className="panel-n">
              {gamePassports.length} 通行证 / {gameAccounts.length} 区服
            </span>
          </h3>
          <p className="muted">
            授权码按<strong>通行证</strong>通用：同一个通行证换哪个区服都是这一串，
            填一次就够，不需要每个区各填一遍。
          </p>

          <div className="row-input">
            <input
              value={newAcct}
              placeholder="新增账号，如：1001 · 白银区"
              onChange={(e) => setNewAcct(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && newAcct.trim()) {
                  void run(async () => {
                    await api.addAccount(game.id, newAcct.trim());
                    setNewAcct('');
                  }, '已添加账号');
                }
              }}
            />
            <button
              className="primary sm"
              disabled={busy || !newAcct.trim()}
              onClick={() =>
                void run(async () => {
                  await api.addAccount(game.id, newAcct.trim());
                  setNewAcct('');
                }, '已添加账号')
              }
            >
              添加
            </button>
          </div>

          <div className="list">
            {gamePassports.map((p) => {
              const servers = gameAccounts.filter(
                (a) => a.label.split('·')[0].trim() === p.code,
              );
              return (
                <div key={p.id} className="pp-block">
                  <div className="li">
                    <span className="li-name">
                      <b className="pp-code-sm">{p.code}</b>
                      <span className="li-meta">
                        {servers.length > 0
                          ? servers.map((s) => s.label.split('·')[1]?.trim() || s.label).join(' / ')
                          : '无区服账号'}
                      </span>
                    </span>
                    <button
                      className={`pp-key ${p.auth_code ? '' : 'empty'}`}
                      title={p.auth_code ? `已填：${p.auth_code}（点击修改）` : '点击填写授权码'}
                      onClick={() => {
                        setErr(null);
                        setPassDraft(p);
                      }}
                    >
                      {p.auth_code ? '授权码' : '填授权码'}
                    </button>
                  </div>

                  {servers.map((s) => (
                    <div key={s.id} className="li sub">
                      <span className="li-name">
                        {s.label.split('·')[1]?.trim() || s.label}
                        <span className="li-meta">{charsOfAccount(s.id)} 角色</span>
                      </span>
                      {(() => {
                        const due = s.month_card_until;
                        const d = due === null ? null : api.daysLeft(due);
                        return (
                          <button
                            className={`mc-mini ${d === null ? 'add' : api.urgency(d)}`}
                            title={
                              d === null
                                ? `${s.label} 还没登记月卡（点击登记）`
                                : `${s.label} 月卡 ${api.fmtDate(due!)}，${d < 0 ? '已到期' : `剩 ${d} 天`}（点击修改）`
                            }
                            onClick={() => {
                              setErr(null);
                              setMcDraft(s);
                            }}
                          >
                            {d === null ? '月卡' : d < 0 ? '过期' : `${d}天`}
                          </button>
                        );
                      })()}
                      <button
                        className="mini"
                        title="改账号名 / 备注"
                        onClick={() => {
                          setErr(null);
                          setAcctDraft(s);
                        }}
                      >
                        ✎
                      </button>
                      <button
                        className="mini danger"
                        title="删除这个区服账号（角色保留）"
                        onClick={() => {
                          setErr(null);
                          setConfirm({
                            title: '删除区服账号？',
                            desc: `「${s.label}」：它下面的 ${charsOfAccount(s.id)} 个角色不会被删，只是回到「未分账号」，打卡记录也保留。`,
                            okText: '删除',
                            okMsg: '已删除账号',
                            run: () => api.deleteAccount(s.id),
                          });
                        }}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              );
            })}
            {gamePassports.length === 0 && <div className="muted">这个游戏还没有账号</div>}
          </div>
        </section>
      )}

      {/* ───── 游戏 ───── */}
      <section className="panel">
        <h3>游戏</h3>
        <div className="row-input">
          <input
            value={newGame}
            placeholder="游戏名，如：诛仙世界"
            onChange={(e) => setNewGame(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && newGame.trim()) {
                void run(async () => {
                  await api.addGame(newGame.trim());
                  setNewGame('');
                }, '已添加游戏');
              }
            }}
          />
          <button
            className="primary sm"
            disabled={busy || !newGame.trim()}
            onClick={() =>
              void run(async () => {
                await api.addGame(newGame.trim());
                setNewGame('');
              }, '已添加游戏')
            }
          >
            添加
          </button>
        </div>

        <div className="list">
          {state.games.map((g) => (
            <div key={g.id} className="li">
              <span className="li-name">
                {g.name}
                <span className="li-meta">
                  {state.characters.filter((c) => c.game_id === g.id).length} 角色 ·{' '}
                  {state.items.filter((i) => i.game_id === g.id).length} 打卡项
                </span>
              </span>
              <button
                className="mini"
                title="重命名"
                onClick={() => {
                  setErr(null);
                  setEdit({ kind: 'game', id: g.id, name: g.name });
                }}
              >
                ✎
              </button>
              <button
                className="mini danger"
                title="删除（连同角色与打卡项）"
                onClick={() => {
                  const nc = state.characters.filter((c) => c.game_id === g.id).length;
                  const ni = state.items.filter((i) => i.game_id === g.id).length;
                  setErr(null);
                  setConfirm({
                    title: `删除游戏「${g.name}」？`,
                    desc: `它的 ${nc} 个角色、${ni} 个打卡项以及这些打卡项的全部历史记录都会一起删掉，无法撤销。`,
                    okText: '删除游戏',
                    okMsg: '已删除游戏',
                    run: () => api.deleteGame(g.id),
                  });
                }}
              >
                ×
              </button>
            </div>
          ))}
          {state.games.length === 0 && <div className="muted">还没有游戏</div>}
        </div>
      </section>

      {/* ───── 角色（当前游戏） ───── */}
      {game && (
        <section className="panel">
          <h3>
            角色 · {game.name}
            <span className="panel-n">{chars.length}</span>
          </h3>

          <div className="row-input">
            <input
              value={newChar}
              placeholder="角色名"
              onChange={(e) => setNewChar(e.target.value)}
            />
            {/* 账号改成下拉：原来让用户手打「通行证 · 区服」，打错一个字就会
                悄悄多建一个账号行，比不给填还糟 */}
            <select
              className="wide"
              value={newCharAcctId}
              onChange={(e) => setNewCharAcctId(e.target.value)}
            >
              <option value="">未分账号</option>
              {gameAccounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
            <button
              className="primary sm"
              disabled={busy || !newChar.trim()}
              onClick={() =>
                void run(async () => {
                  const acct = gameAccounts.find((a) => String(a.id) === newCharAcctId);
                  await api.addCharacter(game.id, newChar.trim(), acct?.label);
                  setNewChar('');
                  setNewCharAcctId('');
                }, '已添加角色')
              }
            >
              添加
            </button>
          </div>
          <p className="muted" style={{ marginTop: -4 }}>
            下拉里没有要选的账号？先在上面「通行证与授权码」里加一行，再回来分配。
          </p>

          {chars.length > 6 && (
            <input
              className="search"
              value={charQuery}
              placeholder={`在 ${chars.length} 个角色里搜…`}
              onChange={(e) => setCharQuery(e.target.value)}
            />
          )}

          <div className="list dense">
            {shownChars.map((c) => {
              const acct = state.accounts?.find((a) => a.id === c.account_id);
              return (
                <div key={c.id} className="li">
                  <span className="li-name">
                    {c.name}
                    {(acct?.label || c.account) && (
                      <span className="li-meta">{acct?.label || c.account}</span>
                    )}
                  </span>
                  <button
                    className="mini"
                    title="改名字 / 归属账号"
                    onClick={() => {
                      setErr(null);
                      setEdit({
                        kind: 'char',
                        id: c.id,
                        name: c.name,
                        accountId: c.account_id,
                      });
                    }}
                  >
                    ✎
                  </button>
                  <button
                    className="mini danger"
                    title="删除"
                    onClick={() => {
                      setErr(null);
                      setConfirm({
                        title: `删除角色「${c.name}」？`,
                        desc: '它的打卡记录会一起删掉，无法撤销。如果只是想换账号，请用 ✎ 编辑归属。',
                        okText: '删除角色',
                        okMsg: '已删除角色',
                        run: () => api.deleteCharacter(c.id),
                      });
                    }}
                  >
                    ×
                  </button>
                </div>
              );
            })}
            {shownChars.length === 0 && <div className="muted">没匹配的角色</div>}
          </div>
        </section>
      )}

      {/* ───── 打卡项（当前游戏） ───── */}
      {game && (
        <section className="panel">
          <h3>
            打卡项 · {game.name}
            <span className="panel-n">{items.length}</span>
          </h3>

          <div className="row-input">
            <input
              value={newItem}
              placeholder="如：风云事件"
              onChange={(e) => setNewItem(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && newItem.trim()) {
                  void run(async () => {
                    await api.addItem(game.id, newItem.trim(), newItemCycle);
                    setNewItem('');
                  }, '已添加打卡项');
                }
              }}
            />
            <select
              value={newItemCycle}
              onChange={(e) => setNewItemCycle(e.target.value as api.Cycle)}
            >
              {api.CYCLE_ORDER.map((c) => (
                <option key={c} value={c}>
                  {api.CYCLE_LABEL[c]}
                </option>
              ))}
            </select>
            <button
              className="primary sm"
              disabled={busy || !newItem.trim()}
              onClick={() =>
                void run(async () => {
                  await api.addItem(game.id, newItem.trim(), newItemCycle);
                  setNewItem('');
                }, '已添加打卡项')
              }
            >
              添加
            </button>
          </div>

          <div className="list">
            {items.map((it) => (
              <div key={it.id} className="li">
                <span className="li-name">
                  {it.name}
                  <span className={`tag c-${it.cycle}`}>{api.CYCLE_LABEL[it.cycle]}</span>
                </span>
                {/* 记录数放在按钮左边并固定宽度：放在最右侧会让「3 条」和「117 条」
                    把两个按钮挤到不同的 x 上，整列看着是歪的 */}
                <span className="li-count">{marksOf(it.id)} 条记录</span>
                <button
                  className="mini"
                  title="编辑名称 / 周期"
                  onClick={() => {
                    setErr(null);
                    setEdit({
                      kind: 'item',
                      id: it.id,
                      name: it.name,
                      cycle: it.cycle,
                      oldCycle: it.cycle,
                      marks: marksOf(it.id),
                    });
                  }}
                >
                  ✎
                </button>
                <button
                  className="mini danger"
                  title="删除"
                  onClick={() => {
                    const n = marksOf(it.id);
                    setErr(null);
                    setConfirm({
                      title: `删除打卡项「${it.name}」？`,
                      desc:
                        n > 0
                          ? `它的 ${n} 条历史勾选记录会一起删掉，无法撤销。`
                          : '它还没有历史记录。',
                      okText: '删除打卡项',
                      okMsg: '已删除打卡项',
                      run: () => api.deleteItem(it.id),
                    });
                  }}
                >
                  ×
                </button>
              </div>
            ))}
            {items.length === 0 && <div className="muted">这个游戏还没有打卡项</div>}
          </div>
        </section>
      )}

      <div className="foot-note">
        数据存本机 <code>%APPDATA%\com.checkdeck.app\checkdeck.db</code>，不上传、不联网。
      </div>

      {/* ───── 编辑弹窗（游戏 / 角色 / 打卡项 共用一个） ───── */}
      {edit && (
        <Modal
          title={
            edit.kind === 'game' ? '重命名游戏' : edit.kind === 'char' ? '编辑角色' : '编辑打卡项'
          }
          busy={busy}
          okDisabled={!edit.name.trim()}
          onCancel={() => setEdit(null)}
          onOk={() => void saveEdit()}
        >
          <label>
            <span>{edit.kind === 'game' ? '游戏名' : edit.kind === 'char' ? '角色名' : '名称'}</span>
            <input
              autoFocus
              value={edit.name}
              onChange={(e) => setEdit({ ...edit, name: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && edit.name.trim()) void saveEdit();
              }}
            />
          </label>

          {edit.kind === 'char' && (
            <label>
              <span>所属账号</span>
              <select
                value={edit.accountId ?? ''}
                onChange={(e) => {
                  const v = e.target.value;
                  setEdit({ ...edit, accountId: v === '' ? null : Number(v) });
                }}
              >
                <option value="">未分账号</option>
                {gameAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
            </label>
          )}

          {edit.kind === 'item' && (
            <label>
              <span>周期</span>
              <select
                value={edit.cycle}
                onChange={(e) => setEdit({ ...edit, cycle: e.target.value as api.Cycle })}
              >
                {api.CYCLE_ORDER.map((c) => (
                  <option key={c} value={c}>
                    {api.CYCLE_LABEL[c]}
                  </option>
                ))}
              </select>
            </label>
          )}

          {edit.kind === 'item' && edit.cycle !== edit.oldCycle && (
            <div className="hint-warn">
              周期从「{api.CYCLE_LABEL[edit.oldCycle]}」改成「{api.CYCLE_LABEL[edit.cycle]}」
              后，这个打卡项现有的 <b>{edit.marks} 条</b>历史勾选会被清掉。
              {edit.marks > 0 &&
                ' 它们记的是旧周期的键，留着也不会再显示，但周期改回去时会突然变成「已完成」，所以必须清。'}
            </div>
          )}

          {err && <div className="form-err">{err}</div>}
        </Modal>
      )}

      {/* ───── 删除确认 ───── */}
      {confirm && (
        <Modal
          title={confirm.title}
          desc={confirm.desc}
          okText={confirm.okText}
          danger
          busy={busy}
          onCancel={() => setConfirm(null)}
          onOk={() => void doConfirm()}
        >
          {err && <div className="form-err">{err}</div>}
        </Modal>
      )}

      {passDraft && (
        <Modal
          title={`通行证 ${passDraft.code} · 授权码`}
          desc="换哪个区服都是这一串，填一次，这个通行证下所有区服共用。"
          busy={busy}
          onCancel={() => setPassDraft(null)}
          onOk={() =>
            void run(async () => {
              await api.updatePassport(passDraft.id, passDraft.auth_code, passDraft.note);
              setPassDraft(null);
            }, '已保存授权码')
          }
        >
          <label>
            <span>授权码</span>
            <input
              autoFocus
              value={passDraft.auth_code}
              placeholder="粘贴授权码"
              onChange={(e) => setPassDraft({ ...passDraft, auth_code: e.target.value })}
            />
          </label>

          <label>
            <span>备注（选填）</span>
            <input
              value={passDraft.note}
              placeholder="如：通行证 1002，同账号另有区服…"
              onChange={(e) => setPassDraft({ ...passDraft, note: e.target.value })}
            />
          </label>

          {err && <div className="form-err">{err}</div>}
        </Modal>
      )}

      {acctDraft && (
        <Modal
          title="区服账号"
          busy={busy}
          okDisabled={!acctDraft.label.trim()}
          onCancel={() => setAcctDraft(null)}
          onOk={() =>
            void run(async () => {
              await api.updateAccount(acctDraft.id, acctDraft.label.trim(), acctDraft.note);
              setAcctDraft(null);
            }, '已保存账号')
          }
        >
          <label>
            <span>账号名（通行证号 · 区服）</span>
            <input
              autoFocus
              value={acctDraft.label}
              placeholder="如：1001 · 白银区"
              onChange={(e) => setAcctDraft({ ...acctDraft, label: e.target.value })}
            />
          </label>

          <label>
            <span>备注（选填）</span>
            <input
              value={acctDraft.note}
              placeholder="如：通行证 1002，同账号另有区服…"
              onChange={(e) => setAcctDraft({ ...acctDraft, note: e.target.value })}
            />
          </label>

          {err && <div className="form-err">{err}</div>}
        </Modal>
      )}

      {mcDraft && (
        <Modal
          title={`${mcDraft.label} · 月卡`}
          desc="按区服单独登记。清空日期再保存 = 取消登记，界面不会把它当成「剩 0 天」。"
          busy={busy}
          onCancel={() => setMcDraft(null)}
          onOk={() =>
            void run(async () => {
              await api.setMonthCard(mcDraft.id, mcDraft.month_card_until);
              setMcDraft(null);
            }, '已保存月卡')
          }
        >
          <label>
            <span>到期日</span>
            <input
              autoFocus
              type="date"
              value={
                mcDraft.month_card_until === null
                  ? ''
                  : api.fmtDate(mcDraft.month_card_until)
              }
              onChange={(e) => {
                const v = e.target.value;
                const due = v ? new Date(`${v}T23:59:59`).getTime() : null;
                setMcDraft({
                  ...mcDraft,
                  month_card_until: due !== null && Number.isNaN(due) ? null : due,
                });
              }}
            />
          </label>
          {err && <div className="form-err">{err}</div>}
        </Modal>
      )}
    </div>
  );
}
