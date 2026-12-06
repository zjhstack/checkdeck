// CheckDeck 主进程
//
// 只有两件事：开库 / 提供 IPC。没有任何联网、没有定时器、没有后台线程。
// 打卡软件的全部价值在"打开就能勾、勾完就走"，多一个后台任务都是负担。

mod db;
mod import;

use std::sync::Mutex;

use rusqlite::Connection;
use tauri::{Manager, State};

use db::{Db, State as AppState};

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 写操作必须检查影响行数。
///
/// SQLite 的 UPDATE/DELETE 命中 0 行不报错。如果不检查，前端就会收到"成功"，
/// 界面上什么都没变，用户以为改好了 —— 这是最坏的一种谎：它不报错，所以永远查不出来。
fn require_changed(n: usize, what: &str) -> Result<(), String> {
    if n == 0 {
        return Err(format!("{what}不存在（可能已被删除），请刷新后重试"));
    }
    Ok(())
}

#[tauri::command]
fn load_state(st: State<'_, Db>) -> Result<AppState, String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    db::load_state(&conn).map_err(|e| e.to_string())
}

/// 勾 / 取消勾。period 由前端按周期算好传进来（daily=2026-12-06 / weekly=2026-W49 / monthly=2026-12）。
#[tauri::command]
fn toggle_mark(
    st: State<'_, Db>,
    item_id: i64,
    character_id: i64,
    period: String,
    done: bool,
) -> Result<(), String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    if done {
        conn.execute(
            "INSERT OR REPLACE INTO marks (item_id, character_id, period, done_at) VALUES (?1,?2,?3,?4)",
            rusqlite::params![item_id, character_id, period, now_ms()],
        )
        .map_err(|e| e.to_string())?;
    } else {
        conn.execute(
            "DELETE FROM marks WHERE item_id=?1 AND character_id=?2 AND period=?3",
            rusqlite::params![item_id, character_id, period],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 批量勾选/取消。一次事务写完，避免"全选 18 个角色"发 18 次 IPC、
/// 中途失败留半截状态。前端仍逐格乐观更新，失败时统一 reload 回滚。
#[tauri::command]
fn set_marks(
    st: State<'_, Db>,
    pairs: Vec<(i64, i64)>,
    period: String,
    done: bool,
) -> Result<usize, String> {
    if period.is_empty() {
        return Err("周期不能为空".into());
    }
    let mut conn = st.0.lock().map_err(|e| e.to_string())?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let mut changed = 0usize;
    for (item_id, char_id) in pairs {
        if done {
            // SELECT ... WHERE EXISTS 让被删掉的项/角色自然失败，不凭空造孤儿记录
            let n = tx
                .execute(
                    "INSERT OR REPLACE INTO marks (item_id,character_id,period,done_at)
                     SELECT ?1,?2,?3,?4
                     WHERE EXISTS (SELECT 1 FROM items WHERE id=?1)
                       AND EXISTS (SELECT 1 FROM characters WHERE id=?2)",
                    rusqlite::params![item_id, char_id, period, now_ms()],
                )
                .map_err(|e| e.to_string())?;
            require_changed(n, "打卡项或角色")?;
            changed += 1;
        } else {
            tx.execute(
                "DELETE FROM marks WHERE item_id=?1 AND character_id=?2 AND period=?3",
                rusqlite::params![item_id, char_id, period],
            )
            .map_err(|e| e.to_string())?;
            changed += 1;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(changed)
}

/// 某个「通行证 · 区服」的月卡到期日。传 None 表示清除（不是 0 天）。
#[tauri::command]
fn set_month_card(st: State<'_, Db>, id: i64, due_at: Option<i64>) -> Result<(), String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let n = conn
        .execute(
            "UPDATE accounts SET month_card_until=?1 WHERE id=?2",
            rusqlite::params![due_at, id],
        )
        .map_err(|e| e.to_string())?;
    require_changed(n, "区服账号")
}

#[tauri::command]
fn add_game(st: State<'_, Db>, name: String) -> Result<i64, String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let sort: i64 = conn
        .query_row("SELECT COALESCE(MAX(sort),-1)+1 FROM games", [], |r| r.get(0))
        .unwrap_or(0);
    conn.execute("INSERT INTO games (name, sort) VALUES (?1, ?2)", rusqlite::params![name, sort])
        .map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

/// 按 label 找账号，没有就建一个。返回账号 id。
///
/// 这样"新增角色时顺手填账号"就不会造出孤儿角色 —— 凡是写了账号文本的角色，
/// 一定有对应的账号行，授权码才有地方挂。
fn resolve_account(conn: &rusqlite::Connection, game_id: i64, label: &str) -> Option<i64> {
    let label = label.trim();
    if label.is_empty() {
        return None;
    }
    if let Ok(id) = conn.query_row(
        "SELECT id FROM accounts WHERE game_id=?1 AND label=?2",
        rusqlite::params![game_id, label],
        |r| r.get::<_, i64>(0),
    ) {
        return Some(id);
    }
    let sort: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(sort),-1)+1 FROM accounts WHERE game_id=?1",
            [game_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    conn.execute(
        "INSERT INTO accounts (game_id, label, sort) VALUES (?1,?2,?3)",
        rusqlite::params![game_id, label, sort],
    )
    .ok()?;
    // 顺手把通行证建出来：授权码挂在通行证上，晚建不如现在建
    let _ = crate::import::ensure_passport(conn, game_id, label);
    Some(conn.last_insert_rowid())
}

/// 通行证：授权码按通行证通用（换区服不变），所以只有这张表存码。
#[tauri::command]
fn update_passport(st: State<'_, Db>, id: i64, auth_code: String, note: String) -> Result<(), String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let n = conn
        .execute(
            "UPDATE passports SET auth_code=?1, note=?2 WHERE id=?3",
            rusqlite::params![auth_code.trim(), note.trim(), id],
        )
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("通行证不存在（可能已被删除）".into());
    }
    Ok(())
}

#[tauri::command]
fn add_account(st: State<'_, Db>, game_id: i64, label: String) -> Result<i64, String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let label = label.trim().to_string();
    if label.is_empty() {
        return Err("账号名不能为空".into());
    }
    resolve_account(&conn, game_id, &label).ok_or_else(|| "建账号失败".to_string())
}

/// 改账号（通行证 · 区服）的名字与备注。授权码不在这里 —— 它挂通行证上。
#[tauri::command]
fn update_account(st: State<'_, Db>, id: i64, label: String, note: String) -> Result<(), String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let n = conn
        .execute(
            "UPDATE accounts SET label=?1, note=?2 WHERE id=?3",
            rusqlite::params![label.trim(), note.trim(), id],
        )
        .map_err(|e| e.to_string())?;
    if n == 0 {
        // 不能装作改成功：id 不存在时前端 reload 也看不到变化，等于说了个假话
        return Err("账号不存在（可能已被删除）".into());
    }
    // 角色上那份账号文本也跟着改，否则显示兜底会变成旧名字
    conn.execute(
        "UPDATE characters SET account=?1 WHERE account_id=?2",
        rusqlite::params![label.trim(), id],
    )
    .map_err(|e| e.to_string())?;
    // 区服改名可能改变通行证号（理论上不会，但保持两者一致）
    let _ = crate::import::ensure_passport(&conn, 
        conn.query_row("SELECT game_id FROM accounts WHERE id=?1", [id], |r| r.get::<_, i64>(0))
            .unwrap_or(0),
        label.trim());
    Ok(())
}

/// 删账号：角色不删（用户删的是"登录账号"，不是角色），
/// 靠外键 ON DELETE SET NULL 把它们放回"未分账号"。
#[tauri::command]
fn delete_account(st: State<'_, Db>, id: i64) -> Result<(), String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let n = conn
        .execute("DELETE FROM accounts WHERE id=?1", [id])
        .map_err(|e| e.to_string())?;
    require_changed(n, "账号")
}

#[tauri::command]
fn rename_game(st: State<'_, Db>, id: i64, name: String) -> Result<(), String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("游戏名不能为空".into());
    }
    let n = conn
        .execute("UPDATE games SET name=?1 WHERE id=?2", rusqlite::params![name, id])
        .map_err(|e| e.to_string())?;
    require_changed(n, "游戏")
}

#[tauri::command]
fn delete_game(st: State<'_, Db>, id: i64) -> Result<(), String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let n = conn
        .execute("DELETE FROM games WHERE id=?1", [id])
        .map_err(|e| e.to_string())?;
    require_changed(n, "游戏")
}

#[tauri::command]
fn add_character(
    st: State<'_, Db>,
    game_id: i64,
    name: String,
    account: Option<String>,
) -> Result<i64, String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let name = name.trim().to_string();
    if name.is_empty() {
        // 空名字的角色在打卡页会变成一个没有标签的空按钮，点得到但认不出是谁
        return Err("角色名不能为空".into());
    }
    let acct_text = account.unwrap_or_default();
    // 填了账号文本就保证有账号实体，不留孤儿（授权码得挂在账号上）
    let account_id = resolve_account(&conn, game_id, &acct_text);
    let sort: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(sort),-1)+1 FROM characters WHERE game_id=?1",
            [game_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    conn.execute(
        "INSERT INTO characters (game_id, account_id, account, name, sort)
         VALUES (?1,?2,?3,?4,?5)",
        rusqlite::params![game_id, account_id, acct_text.trim(), name, sort],
    )
    .map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

/// 改角色：名字 + 所属账号，一次提交（前端是同一个编辑框）。
///
/// `account_id = None` 表示放回「未分账号」。这是 v1.1 缺的能力 ——
/// 之前角色挂错账号只能删了重加，而删角色会连它的打卡记录一起删掉，
/// 等于为了改一个归属字段牺牲历史，用户不会接受。
#[tauri::command]
fn update_character(
    st: State<'_, Db>,
    id: i64,
    name: String,
    account_id: Option<i64>,
) -> Result<(), String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("角色名不能为空".into());
    }

    // 角色必须存在，顺便拿到它属于哪个游戏（跨游戏归账号会把分组串掉）
    let char_game: i64 = conn
        .query_row("SELECT game_id FROM characters WHERE id=?1", [id], |r| r.get(0))
        .map_err(|_| "角色不存在（可能已被删除），请刷新后重试".to_string())?;

    // 目标账号的 label：角色的 account 文本是显示兜底，不同步就会显示旧账号名
    let mut acct_text = String::new();
    if let Some(aid) = account_id {
        let (ag, label): (i64, String) = conn
            .query_row(
                "SELECT game_id, label FROM accounts WHERE id=?1",
                [aid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|_| "要归入的账号不存在（可能已被删除）".to_string())?;
        if ag != char_game {
            return Err("不能把角色归到别的游戏的账号上".into());
        }
        acct_text = label;
    }

    let n = conn
        .execute(
            "UPDATE characters SET name=?1, account_id=?2, account=?3 WHERE id=?4",
            rusqlite::params![name, account_id, acct_text, id],
        )
        .map_err(|e| e.to_string())?;
    require_changed(n, "角色")
}

#[tauri::command]
fn rename_character(st: State<'_, Db>, id: i64, name: String) -> Result<(), String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("角色名不能为空".into());
    }
    let n = conn
        .execute("UPDATE characters SET name=?1 WHERE id=?2", rusqlite::params![name, id])
        .map_err(|e| e.to_string())?;
    require_changed(n, "角色")
}

#[tauri::command]
fn delete_character(st: State<'_, Db>, id: i64) -> Result<(), String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let n = conn
        .execute("DELETE FROM characters WHERE id=?1", [id])
        .map_err(|e| e.to_string())?;
    require_changed(n, "角色")
}

#[tauri::command]
fn add_item(
    st: State<'_, Db>,
    game_id: i64,
    name: String,
    cycle: String,
) -> Result<i64, String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let sort: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(sort),-1)+1 FROM items WHERE game_id=?1",
            [game_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    conn.execute(
        "INSERT INTO items (game_id, name, cycle, sort) VALUES (?1,?2,?3,?4)",
        rusqlite::params![game_id, name, cycle, sort],
    )
    .map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

/// 改打卡项。返回「被清掉的历史勾选条数」。
///
/// 周期一改，旧的 period 键就再也匹配不上当前键了：那些 marks 既查不到、也不会被
/// 任何逻辑删除，属于永久僵尸数据。更糟的是用户把周期改回去时，它们会突然"复活"
/// 成已完成，看起来像软件自己乱勾。所以改周期 = 清掉该打卡项的历史勾选，
/// 并把条数回报给前端如实告知（前端在弹窗里已经先说明会清掉多少条）。
#[tauri::command]
fn update_item(st: State<'_, Db>, id: i64, name: String, cycle: String) -> Result<i64, String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("打卡项名称不能为空".into());
    }
    if !["daily", "weekly", "monthly", "none"].contains(&cycle.as_str()) {
        return Err(format!("不认识的周期：{cycle}"));
    }
    let old_cycle: String = conn
        .query_row("SELECT cycle FROM items WHERE id=?1", [id], |r| r.get(0))
        .map_err(|_| "打卡项不存在（可能已被删除），请刷新后重试".to_string())?;

    let n = conn
        .execute(
            "UPDATE items SET name=?1, cycle=?2 WHERE id=?3",
            rusqlite::params![name, cycle, id],
        )
        .map_err(|e| e.to_string())?;
    require_changed(n, "打卡项")?;

    if old_cycle != cycle {
        let cleared = conn
            .execute("DELETE FROM marks WHERE item_id=?1", [id])
            .map_err(|e| e.to_string())?;
        return Ok(cleared as i64);
    }
    Ok(0)
}

#[tauri::command]
fn delete_item(st: State<'_, Db>, id: i64) -> Result<(), String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let n = conn
        .execute("DELETE FROM items WHERE id=?1", [id])
        .map_err(|e| e.to_string())?;
    require_changed(n, "打卡项")
}

#[tauri::command]
fn add_event(
    st: State<'_, Db>,
    title: String,
    due_at: Option<i64>,
    note: Option<String>,
    game_id: Option<i64>,
) -> Result<i64, String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let title = title.trim().to_string();
    if title.is_empty() {
        return Err("事件名称不能为空".into());
    }
    conn.execute(
        "INSERT INTO events (game_id, title, due_at, note) VALUES (?1,?2,?3,?4)",
        rusqlite::params![game_id, title, due_at, note.unwrap_or_default()],
    )
    .map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

#[tauri::command]
fn update_event(
    st: State<'_, Db>,
    id: i64,
    title: String,
    due_at: Option<i64>,
    note: Option<String>,
) -> Result<(), String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let title = title.trim().to_string();
    if title.is_empty() {
        return Err("事件名称不能为空".into());
    }
    let n = conn
        .execute(
            "UPDATE events SET title=?1, due_at=?2, note=?3 WHERE id=?4",
            rusqlite::params![title, due_at, note.unwrap_or_default(), id],
        )
        .map_err(|e| e.to_string())?;
    require_changed(n, "事件")
}

#[tauri::command]
fn toggle_event(st: State<'_, Db>, id: i64, done: bool) -> Result<(), String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let n = conn
        .execute(
            "UPDATE events SET done=?1 WHERE id=?2",
            rusqlite::params![if done { 1 } else { 0 }, id],
        )
        .map_err(|e| e.to_string())?;
    require_changed(n, "事件")
}

#[tauri::command]
fn delete_event(st: State<'_, Db>, id: i64) -> Result<(), String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    let n = conn
        .execute("DELETE FROM events WHERE id=?1", [id])
        .map_err(|e| e.to_string())?;
    require_changed(n, "事件")
}

/// 手动触发迁移（前端「从 BrickDeck 迁移」按钮）。
/// 已迁移过会返回 skipped 原因，不重复导入。
#[tauri::command]
fn import_from_brickdeck(st: State<'_, Db>) -> Result<import::ImportReport, String> {
    let mut conn = st.0.lock().map_err(|e| e.to_string())?;
    Ok(import::run(&mut conn))
}

/// 迁移是否可做（旧库在不在），供前端决定按钮是否可点
#[tauri::command]
fn import_available(st: State<'_, Db>) -> Result<bool, String> {
    let conn = st.0.lock().map_err(|e| e.to_string())?;
    Ok(db::get_meta(&conn, "imported_from_brickdeck").is_none()
        && import::brickdeck_db_path().is_some())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("拿不到应用数据目录：{e}"))?;
            std::fs::create_dir_all(&dir)?;
            let path = dir.join("checkdeck.db");

            let mut conn = Connection::open(&path)?;
            db::ensure_schema(&conn)?;

            // v1.0 迁过来的库只有 characters.account 文本、没有账号实体。
            // 就地补齐（幂等，无待补行时秒返回），用户不需要"重新迁移一次"才能看到分组。
            let filled = import::backfill_accounts(&mut conn);
            if filled > 0 {
                eprintln!("[import] 补建账号实体 {filled} 条");
            }
            // 上一版把授权码挂在「通行证 · 区服」上；这一版改成挂通行证，需要补建通行证行
            let filled_pp = import::backfill_passports(&mut conn);
            if filled_pp > 0 {
                eprintln!("[import] 补建通行证 {filled_pp} 条");
            }

            // 上一版把旧库的 source_type 写成了备注（「类型：official（来自 BrickDeck）」），
            // 每条倒计时都挂这一句，纯噪音。这里清一次，12 行表，代价可忽略。
            let _ = conn.execute(
                "UPDATE events SET note='' WHERE note LIKE '类型：%来自 BrickDeck%'",
                [],
            );

            // 首次启动自动迁移一次：用户第一次打开就有全部角色和历史，
            // 不需要先去设置里找一个「迁移」按钮。
            if db::get_meta(&conn, "imported_from_brickdeck").is_none() {
                let rep = import::run(&mut conn);
                // 迁移失败不阻断启动（可能旧库不在），前端会在设置页显示可重试按钮
                if let Some(why) = rep.skipped {
                    eprintln!("[import] 首次自动迁移未执行：{why}");
                }
            }

            app.manage(Db(Mutex::new(conn)));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_state,
            toggle_mark,
            set_marks,
            set_month_card,
            add_game,
            rename_game,
            delete_game,
            add_account,
            update_account,
            update_passport,
            delete_account,
            add_character,
            update_character,
            rename_character,
            delete_character,
            add_item,
            update_item,
            delete_item,
            add_event,
            update_event,
            toggle_event,
            delete_event,
            import_from_brickdeck,
            import_available,
        ])
        .run(tauri::generate_context!())
        .expect("error while running CheckDeck");
}
