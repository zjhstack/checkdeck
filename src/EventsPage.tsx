import { useMemo, useState } from 'react';
import * as api from './api';
import { Modal } from './Modal';

interface Props {
  events: api.EventRow[];
  games: api.Game[];
  gameId: number | null;
  /** 全部区服账号：月卡倒计时按区服看，所以不能只传当前游戏的 */
  accounts: api.Account[];
  onChanged: () => Promise<void> | void;
  onGoSettings: () => void;
}

// 剩余天数 / 日期格式 / 紧迫度色阶与打卡页的月卡共用同一套口径
const { daysLeft, fmtDate, urgency } = api;

interface Draft {
  id: number | null;
  title: string;
  date: string;
  note: string;
}

const emptyDraft = (): Draft => ({ id: null, title: '', date: '', note: '' });

export function EventsPage({
  events,
  games,
  gameId,
  accounts,
  onChanged,
  onGoSettings,
}: Props) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /** 待确认的删除（原来点 × 直接删，误触就把一条倒计时弄没了） */
  const [pendingDel, setPendingDel] = useState<api.EventRow | null>(null);

  const groups = useMemo(() => {
    const live: { e: api.EventRow; d: number }[] = [];
    const past: { e: api.EventRow; d: number }[] = [];
    const undated: api.EventRow[] = [];
    for (const e of events) {
      if (e.due_at === null) {
        // 没有截止日的事件不能就这么消失 —— 界面上看不见 = 用户以为它不存在。
        undated.push(e);
        continue;
      }
      const d = daysLeft(e.due_at);
      if (e.done || d < 0) past.push({ e, d });
      else live.push({ e, d });
    }
    live.sort((x, y) => x.d - y.d);
    past.sort((x, y) => y.d - x.d);
    return { live, past, undated };
  }, [events]);

  /**
   * 月卡按「通行证 · 区服」各自到期，没登记的不列出来（没登记 ≠ 还剩 0 天）。
   * 过了期的留着显示"已到期"，让用户知道该续了，而不是悄悄消失。
   */
  const monthCards = useMemo(() => {
    const set = accounts
      .filter((a) => a.month_card_until !== null)
      .map((a) => ({ a, d: api.daysLeft(a.month_card_until!) }));
    set.sort((x, y) => x.d - y.d);
    return set;
  }, [accounts]);
  const noMonthCard = accounts.length - monthCards.length;

  const save = async () => {
    if (!draft) return;
    if (!draft.title.trim()) {
      setErr('请填写事件名称');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      // 到期日按当天 23:59:59 —— 「今天到期」不该在早上 0 点就变红
      let due: number | null = null;
      if (draft.date) {
        const d = new Date(`${draft.date}T23:59:59`);
        due = Number.isNaN(d.getTime()) ? null : d.getTime();
      }
      if (draft.id === null) {
        await api.addEvent(draft.title.trim(), due, draft.note.trim(), gameId);
      } else {
        await api.updateEvent(draft.id, draft.title.trim(), due, draft.note.trim());
      }
      setDraft(null);
      await onChanged();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  /** 勾 / 取消勾。失败必须显式报出来：静默失败会让用户以为已经标记完成。 */
  const toggle = async (e: api.EventRow) => {
    setErr(null);
    try {
      await api.toggleEvent(e.id, !e.done);
      await onChanged();
    } catch (ex) {
      setErr(String(ex));
    }
  };

  const doDelete = async () => {
    if (!pendingDel) return;
    setBusy(true);
    setErr(null);
    try {
      await api.deleteEvent(pendingDel.id);
      await onChanged();
      setPendingDel(null);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  const renderCard = (e: api.EventRow, d: number) => {
    const cls = urgency(d, e.done);
    return (
      <article key={e.id} className={`ev ${cls}`}>
        <div className="ev-days">
          {e.done ? (
            <span className="ev-txt">已完成</span>
          ) : e.due_at === null ? (
            <span className="ev-txt">无期限</span>
          ) : d < 0 ? (
            <span className="ev-txt">已结束</span>
          ) : (
            <>
              <b>{d}</b>
              <span>天</span>
            </>
          )}
        </div>
        <div className="ev-main">
          <div className="ev-title" title={e.title}>
            {e.title}
          </div>
          <div className="ev-sub">
            {e.due_at ? fmtDate(e.due_at) : '无截止日'}
            {e.game_id !== null && games.find((g) => g.id === e.game_id) && (
              <span className="ev-game">· {games.find((g) => g.id === e.game_id)!.name}</span>
            )}
          </div>
          {e.note && <div className="ev-note">{e.note}</div>}
        </div>
        <div className="ev-ops">
          <button
            className="mini"
            title={e.done ? '标记为未完成' : '标记完成'}
            onClick={() => void toggle(e)}
          >
            {e.done ? '↺' : '✓'}
          </button>
          <button
            className="mini"
            title="编辑"
            onClick={() => {
              setErr(null);
              setDraft({
                id: e.id,
                title: e.title,
                date: e.due_at ? fmtDate(e.due_at) : '',
                note: e.note,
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
              setPendingDel(e);
            }}
          >
            ×
          </button>
        </div>
      </article>
    );
  };

  const renderMonthCard = ({ a, d }: { a: api.Account; d: number }) => {
    const cls = api.urgency(d);
    const g = games.find((x) => x.id === a.game_id);
    return (
      <article key={`mc-${a.id}`} className={`ev mc ${cls}`}>
        <div className="ev-days">
          {d < 0 ? (
            <span className="ev-txt">已到期</span>
          ) : (
            <>
              <b>{d}</b>
              <span>天</span>
            </>
          )}
        </div>
        <div className="ev-main">
          <div className="ev-title" title={a.label}>
            {a.label}
          </div>
          <div className="ev-sub">
            月卡到期 · {api.fmtDate(a.month_card_until!)}
            {g && <span className="ev-game">· {g.name}</span>}
          </div>
        </div>
        <div className="ev-ops">
          <button className="mini" title="去设置里改到期日" onClick={onGoSettings}>
            ✎
          </button>
        </div>
      </article>
    );
  };

  return (
    <div className="events">
      <div className="ev-head">
        <h2>事件倒计时</h2>
        <button
          className="primary sm"
          onClick={() => {
            setDraft(emptyDraft());
            setErr(null);
          }}
        >
          + 新建
        </button>
      </div>

      {err && !draft && !pendingDel && <div className="banner bad">{err}</div>}

      {groups.live.length === 0 &&
        groups.past.length === 0 &&
        groups.undated.length === 0 &&
        monthCards.length === 0 && (
        <div className="empty-big">
          <div className="empty-ico">⏳</div>
          <h3>还没有倒计时</h3>
          <p>赛季结束、维护、活动截止 —— 记一条，到期前会告诉你还剩几天。</p>
          <button className="primary" onClick={() => setDraft(emptyDraft())}>
            新建第一条
          </button>
        </div>
      )}

      {monthCards.length > 0 && (
        <>
          <div className="sec-label violet">区服月卡 · {monthCards.length}</div>
          <div className="ev-list">{monthCards.map(renderMonthCard)}</div>
          {noMonthCard > 0 && (
            <div className="mc-hint">
              还有 {noMonthCard} 个区服没登记月卡（没填 ≠ 剩 0 天）
              <button className="link" onClick={onGoSettings}>
                去设置
              </button>
            </div>
          )}
        </>
      )}

      {groups.live.length > 0 && (
        <>
          <div className="sec-label">进行中 · {groups.live.length}</div>
          <div className="ev-list">{groups.live.map(({ e, d }) => renderCard(e, d))}</div>
        </>
      )}

      {groups.undated.length > 0 && (
        <>
          <div className="sec-label dim">无截止日 · {groups.undated.length}</div>
          <div className="ev-list past">{groups.undated.map((e) => renderCard(e, 0))}</div>
        </>
      )}

      {groups.past.length > 0 && (
        <>
          <div className="sec-label dim">已结束 / 已完成 · {groups.past.length}</div>
          <div className="ev-list past">{groups.past.map(({ e, d }) => renderCard(e, d))}</div>
        </>
      )}

      {draft && (
        <Modal
          title={draft.id === null ? '新建倒计时' : '编辑倒计时'}
          busy={busy}
          okDisabled={!draft.title.trim()}
          onCancel={() => setDraft(null)}
          onOk={() => void save()}
        >
          <label>
            <span>名称</span>
            <input
              autoFocus
              value={draft.title}
              placeholder="如：新赛季 S3 结束"
              onChange={(ev) => setDraft({ ...draft, title: ev.target.value })}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter') void save();
              }}
            />
          </label>

          <label>
            <span>到期日</span>
            <input
              type="date"
              value={draft.date}
              onChange={(ev) => setDraft({ ...draft, date: ev.target.value })}
            />
          </label>

          <label>
            <span>备注（选填）</span>
            <input
              value={draft.note}
              placeholder="需要提前准备什么"
              onChange={(ev) => setDraft({ ...draft, note: ev.target.value })}
            />
          </label>

          {err && <div className="form-err">{err}</div>}
        </Modal>
      )}

      {pendingDel && (
        <Modal
          title={`删除倒计时「${pendingDel.title}」？`}
          desc="删掉就找不回来了。如果只是这件事过去了，用 ↺ 标记完成更合适。"
          okText="删除"
          danger
          busy={busy}
          onCancel={() => setPendingDel(null)}
          onOk={() => void doDelete()}
        >
          {err && <div className="form-err">{err}</div>}
        </Modal>
      )}
    </div>
  );
}
