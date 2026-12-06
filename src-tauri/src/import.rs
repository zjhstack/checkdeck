// 从 BrickDeck 一次性迁移
//
// 只读打开 BrickDeck 的真库，绝不写入它（用户两个程序并存，不能互相踩）。
// 迁移完成后在 meta 里记一笔，重复调用直接返回已导入，不做第二次。
//
// 迁什么、不迁什么（都基于真库实测，不是猜）：
//   迁：games 28 · characters 192（带账号 label）· items 21（**只迁真实打过卡的项**）
//       marks 1459（cycle_key 原样当 period）· events 12
//   不迁：task_templates 的其余 213 条（从没打过卡，全导进来只会淹没界面）
//       checkin_task_defs 13 条（game_id 为空的通用模板，没有任何完成记录）

use std::path::Path;

use rusqlite::{Connection, OpenFlags};
use serde::Serialize;

use crate::db;

#[derive(Debug, Default, Serialize)]
pub struct ImportReport {
    pub games: usize,
    pub accounts: usize,
    pub passports: usize,
    pub characters: usize,
    pub items: usize,
    pub marks: usize,
    pub events: usize,
    /// 旧库不在、或表结构对不上时的可读原因（前端如实展示，不装作"已迁移"）
    pub skipped: Option<String>,
}

/// 从「通行证 · 区服」label 里取出通行证号。
///
/// 旧库 label 形如 `1002 · 白银区` / `1003 · 白银区`。
/// 授权码按通行证通用，所以这一半才是码的归属；取不到就整串当通行证号，
/// 宁可多一个分组，也不把角色丢掉。
pub fn passport_of(label: &str) -> String {
    let head = label.split('·').next().unwrap_or("").trim();
    if head.is_empty() {
        label.trim().to_string()
    } else {
        head.to_string()
    }
}

/// 旧库账号的备注（形如「通行证 1002，同账号另有区服：…」）。
///
/// 单独抽出来是因为 v1.0 迁移时只存了 label、没存 note；已经导过的库要靠它补课。
/// 返回 (游戏名, 账号 label) → note。旧库读不到就返回空表，不编。
pub fn account_notes() -> std::collections::HashMap<(String, String), String> {
    let mut out = std::collections::HashMap::new();
    let Some(path) = brickdeck_db_path() else { return out };
    let Ok(src) = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return out;
    };
    let rows: Vec<(String, String, String)> = src
        .prepare(
            "SELECT g.name_cn, COALESCE(a.label,''), COALESCE(a.note,'')
             FROM accounts a JOIN games g ON g.id = a.game_id
             WHERE COALESCE(a.label,'') <> ''",
        )
        .and_then(|mut s| {
            s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<Result<Vec<_>, _>>()
        })
        .unwrap_or_default();
    for (game, label, note) in rows {
        if !note.is_empty() {
            out.insert((game, label), note);
        }
    }
    out
}

/// 确保某个「通行证 · 区服」label 对应的通行证行存在。返回通行证 id。
///
/// 授权码按通行证通用（换区服不变），所以 1002 的三个区服账号共享同一行。
pub fn ensure_passport(conn: &Connection, game_id: i64, label: &str) -> Option<i64> {
    let code = passport_of(label);
    if code.is_empty() {
        return None;
    }
    if let Ok(id) = conn.query_row(
        "SELECT id FROM passports WHERE game_id=?1 AND code=?2",
        rusqlite::params![game_id, code],
        |r| r.get::<_, i64>(0),
    ) {
        return Some(id);
    }
    let sort: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(sort),-1)+1 FROM passports WHERE game_id=?1",
            [game_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    conn.execute(
        "INSERT OR IGNORE INTO passports (game_id, code, sort) VALUES (?1,?2,?3)",
        rusqlite::params![game_id, code, sort],
    )
    .ok()?;
    conn.query_row(
        "SELECT id FROM passports WHERE game_id=?1 AND code=?2",
        rusqlite::params![game_id, code],
        |r| r.get::<_, i64>(0),
    )
    .ok()
}

/// 给「已有账号行、但没有通行证行」的库补建通行证。
///
/// 上一版把授权码错挂在账号（通行证 · 区服）上，通行证表是这一版才有的。
/// 幂等：passports 已经有数据就立刻返回，不会重复插。
pub fn backfill_passports(conn: &mut Connection) -> usize {
    let have: i64 = conn
        .query_row("SELECT COUNT(*) FROM passports", [], |r| r.get(0))
        .unwrap_or(0);
    if have > 0 {
        return 0;
    }
    let rows: Vec<(i64, String)> = conn
        .prepare("SELECT game_id, label FROM accounts ORDER BY game_id, sort, id")
        .and_then(|mut s| {
            s.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()
        })
        .unwrap_or_default();

    let mut created = 0usize;
    let mut seen: std::collections::HashSet<(i64, String)> = std::collections::HashSet::new();
    for (gid, label) in &rows {
        let code = passport_of(label);
        if code.is_empty() || !seen.insert((*gid, code)) {
            continue;
        }
        let before: i64 = conn
            .query_row("SELECT COUNT(*) FROM passports WHERE game_id=?1", [gid], |r| r.get(0))
            .unwrap_or(0);
        ensure_passport(conn, *gid, label);
        let after: i64 = conn
            .query_row("SELECT COUNT(*) FROM passports WHERE game_id=?1", [gid], |r| r.get(0))
            .unwrap_or(0);
        if after > before {
            created += 1;
        }
    }
    created
}

/// 给「v1.0 已迁移过、但没有账号实体」的库补课（就地升级，不用重新迁移）。
///
/// v1.0 只把账号 label 存成了 characters.account 文本；v1.1 要求授权码挂在账号上，
/// 所以必须把这些文本反推成 accounts 行并回填 account_id。幂等：没有待补的行就立刻返回。
pub fn backfill_accounts(conn: &mut Connection) -> usize {
    let pending: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM characters WHERE account_id IS NULL AND TRIM(account) <> ''",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if pending == 0 {
        return 0;
    }

    // 哪些 (游戏, 账号文本) 还没建账号实体
    let pairs: Vec<(i64, String)> = conn
        .prepare(
            "SELECT DISTINCT c.game_id, TRIM(c.account) FROM characters c
             WHERE c.account_id IS NULL AND TRIM(c.account) <> ''
             ORDER BY c.game_id",
        )
        .and_then(|mut s| {
            s.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()
        })
        .unwrap_or_default();

    let notes = account_notes();
    let game_name = |conn: &Connection, gid: i64| -> String {
        conn.query_row("SELECT name FROM games WHERE id=?1", [gid], |r| r.get::<_, String>(0))
            .unwrap_or_default()
    };

    let mut created = 0usize;
    for (gid, label) in &pairs {
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM accounts WHERE game_id=?1 AND label=?2",
                rusqlite::params![gid, label],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if exists > 0 {
            continue;
        }
        let sort: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(sort),-1)+1 FROM accounts WHERE game_id=?1",
                [gid],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let note = notes
            .get(&(game_name(conn, *gid), label.clone()))
            .cloned()
            .unwrap_or_default();
        if conn
            .execute(
                "INSERT INTO accounts (game_id, label, note, sort) VALUES (?1,?2,?3,?4)",
                rusqlite::params![gid, label, note, sort],
            )
            .is_ok()
        {
            created += 1;
        }
        ensure_passport(conn, *gid, label);
    }

    // 回填关联：同一游戏下 label 相同的账号就是它。
    let _ = conn.execute(
        "UPDATE characters SET account_id = (
            SELECT a.id FROM accounts a
            WHERE a.game_id = characters.game_id AND a.label = TRIM(characters.account)
         )
         WHERE account_id IS NULL AND TRIM(account) <> ''",
        [],
    );

    created
}

/// BrickDeck 真库的默认位置
pub fn brickdeck_db_path() -> Option<std::path::PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA")?;
    let p = Path::new(&base).join("com.brickdeck.app").join("brickdeck.db");
    if p.exists() { Some(p) } else { None }
}

fn cycle_of(old: &str) -> &'static str {
    match old {
        "daily" => "daily",
        "weekly" => "weekly",
        "monthly" => "monthly",
        // 赛季 / 不限次 → 不自动重置。宁可"长期"，也不要硬塞进月度然后每月假装重置。
        _ => "none",
    }
}

pub fn run(conn: &mut Connection) -> ImportReport {
    let mut rep = ImportReport::default();

    // 已经导过就不再来一次（避免用户点两下变双份）
    if db::get_meta(conn, "imported_from_brickdeck").is_some() {
        rep.skipped = Some("已经迁移过，本次未重复导入".into());
        return rep;
    }

    let Some(src_path) = brickdeck_db_path() else {
        rep.skipped = Some("没找到 BrickDeck 数据库（%LOCALAPPDATA%/com.brickdeck.app/brickdeck.db）".into());
        return rep;
    };

    let src = match Connection::open_with_flags(&src_path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(c) => c,
        Err(e) => {
            rep.skipped = Some(format!("打不开 BrickDeck 数据库：{e}"));
            return rep;
        }
    };

    let tx = match conn.transaction() {
        Ok(t) => t,
        Err(e) => {
            rep.skipped = Some(format!("开事务失败：{e}"));
            return rep;
        }
    };

    // ── ① 游戏：只补有角色的（旧库 28 个都有角色，等价于全导）
    let game_rows: Vec<(i64, String)> = src
        .prepare(
            "SELECT g.id, g.name_cn FROM games g
             WHERE EXISTS (SELECT 1 FROM accounts a JOIN characters ch ON ch.account_id=a.id
                           WHERE a.game_id=g.id AND ch.name IS NOT NULL AND ch.name<>'')
             ORDER BY g.id",
        )
        .and_then(|mut s| {
            s.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()
        })
        .unwrap_or_default();

    // 旧 game_id → 新 game_id
    let mut gmap: std::collections::HashMap<i64, i64> = std::collections::HashMap::new();
    for (i, (old_id, name)) in game_rows.iter().enumerate() {
        if tx.execute(
            "INSERT INTO games (name, sort) VALUES (?1, ?2)",
            rusqlite::params![name, i as i64],
        )
        .is_ok()
        {
            gmap.insert(*old_id, tx.last_insert_rowid());
            rep.games += 1;
        }
    }

    // ── ② 账号：先建账号实体，角色才能挂上去
    //    旧库没有授权码字段，auth_code 一律留空（用户自己填），
    //    但 note 要带过来 —— 那里写着「通行证 1002，同账号另有区服…」这类关键信息。
    let acct_rows: Vec<(i64, i64, String, String)> = src
        .prepare(
            "SELECT a.id, a.game_id, COALESCE(a.label,''), COALESCE(a.note,'')
             FROM accounts a
             WHERE EXISTS (SELECT 1 FROM characters ch WHERE ch.account_id=a.id)
             ORDER BY a.game_id, a.sort_order, a.id",
        )
        .and_then(|mut s| {
            s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .collect::<Result<Vec<_>, _>>()
        })
        .unwrap_or_default();

    let mut amap: std::collections::HashMap<i64, i64> = std::collections::HashMap::new();
    let mut sort_acct_in_game: std::collections::HashMap<i64, i64> =
        std::collections::HashMap::new();
    let mut seen_pass: std::collections::HashSet<(i64, String)> = std::collections::HashSet::new();
    for (old_a, old_g, label, note) in &acct_rows {
        let Some(new_g) = gmap.get(old_g) else { continue };
        if label.trim().is_empty() {
            continue;
        }
        let s = sort_acct_in_game.entry(*old_g).or_insert(0);
        if tx
            .execute(
                "INSERT INTO accounts (game_id, label, note, sort) VALUES (?1,?2,?3,?4)",
                rusqlite::params![new_g, label.trim(), note, *s],
            )
            .is_ok()
        {
            amap.insert(*old_a, tx.last_insert_rowid());
            *s += 1;
            rep.accounts += 1;
        }
        // 通行证：同一个通行证号在一个游戏里只建一行，授权码挂在它上面
        if seen_pass.insert((*new_g, passport_of(label))) {
            ensure_passport(&tx, *new_g, label);
            rep.passports += 1;
        }
    }

    // ── ③ 角色（account 文本留一份做显示兜底，分组一律认 account_id）
    let char_rows: Vec<(i64, i64, i64, String, String)> = src
        .prepare(
            "SELECT ch.id, a.game_id, a.id, COALESCE(a.label,''), ch.name
             FROM characters ch JOIN accounts a ON a.id=ch.account_id
             WHERE ch.name IS NOT NULL AND ch.name<>''
             ORDER BY a.game_id, a.sort_order, ch.sort_order, ch.id",
        )
        .and_then(|mut s| {
            s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?
                .collect::<Result<Vec<_>, _>>()
        })
        .unwrap_or_default();

    let mut cmap: std::collections::HashMap<i64, i64> = std::collections::HashMap::new();
    let mut sort_in_game: std::collections::HashMap<i64, i64> = std::collections::HashMap::new();
    for (old_ch, old_g, old_a, account, name) in &char_rows {
        let Some(new_g) = gmap.get(old_g) else { continue };
        let s = sort_in_game.entry(*old_g).or_insert(0);
        if tx
            .execute(
                "INSERT INTO characters (game_id, account_id, account, name, sort)
                 VALUES (?1,?2,?3,?4,?5)",
                rusqlite::params![new_g, amap.get(old_a).copied(), account, name, *s],
            )
            .is_ok()
        {
            cmap.insert(*old_ch, tx.last_insert_rowid());
            *s += 1;
            rep.characters += 1;
        }
    }

    // ── ④ 打卡项：只迁「有完成记录」的模板（= 他真的在打的那些）
    let item_rows: Vec<(i64, i64, String, String)> = src
        .prepare(
            "SELECT t.id, t.game_id, t.name, t.cycle
             FROM task_templates t
             WHERE EXISTS (SELECT 1 FROM task_completions c WHERE c.template_id=t.id)
             ORDER BY t.game_id, t.sort_order, t.id",
        )
        .and_then(|mut s| {
            s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .collect::<Result<Vec<_>, _>>()
        })
        .unwrap_or_default();

    let mut imap: std::collections::HashMap<i64, i64> = std::collections::HashMap::new();
    let mut sort_item_in_game: std::collections::HashMap<i64, i64> = std::collections::HashMap::new();
    for (old_it, old_g, name, cycle) in &item_rows {
        let Some(new_g) = gmap.get(old_g) else { continue };
        let s = sort_item_in_game.entry(*old_g).or_insert(0);
        if tx
            .execute(
                "INSERT INTO items (game_id, name, cycle, sort) VALUES (?1,?2,?3,?4)",
                rusqlite::params![new_g, name, cycle_of(cycle), *s],
            )
            .is_ok()
        {
            imap.insert(*old_it, tx.last_insert_rowid());
            *s += 1;
            rep.items += 1;
        }
    }

    // ── ⑤ 完成记录：cycle_key 原样当 period（2026-12-06 / 2026-W49）
    let mark_rows: Vec<(i64, i64, String, i64)> = src
        .prepare(
            "SELECT template_id, character_id, cycle_key, COALESCE(completed_at,0)
             FROM task_completions
             WHERE character_id IS NOT NULL AND cycle_key IS NOT NULL
               AND COALESCE(is_draft,0)=0",
        )
        .and_then(|mut s| {
            s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .collect::<Result<Vec<_>, _>>()
        })
        .unwrap_or_default();

    for (old_t, old_c, key, at) in &mark_rows {
        let (Some(item_id), Some(char_id)) = (imap.get(old_t), cmap.get(old_c)) else { continue };
        if tx
            .execute(
                "INSERT OR IGNORE INTO marks (item_id, character_id, period, done_at)
                 VALUES (?1,?2,?3,?4)",
                rusqlite::params![item_id, char_id, key, at],
            )
            .is_ok()
        {
            rep.marks += 1;
        }
    }

    // ── ⑥ 事件倒计时：end_at 优先，没有就取 start_at
    let event_rows: Vec<(Option<i64>, String, Option<i64>, String)> = src
        .prepare(
            "SELECT game_id, name, COALESCE(end_at, start_at), COALESCE(source_type,'')
             FROM game_events ORDER BY name",
        )
        .and_then(|mut s| {
            s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .collect::<Result<Vec<_>, _>>()
        })
        .unwrap_or_default();

    for (old_g, name, due, _kind) in &event_rows {
        let new_g = old_g.and_then(|g| gmap.get(&g).copied());
        // note 留空：旧库的 source_type 只是"官方/社区"这种内部分类，
        // 迁过来写在每一条备注里只会把界面刷成一堆「类型：official（来自 BrickDeck）」。
        if tx
            .execute(
                "INSERT INTO events (game_id, title, due_at, note) VALUES (?1,?2,?3,'')",
                rusqlite::params![new_g, name, due],
            )
            .is_ok()
        {
            rep.events += 1;
        }
    }

    if let Err(e) = tx.commit() {
        // ⚠️ 不能返回 ImportReport::default() —— 那会把失败原因丢掉，
        //    前端只会看到"迁移了 0 条"，等于把错误伪装成"什么都没有"。
        rep.skipped = Some(format!("提交失败，已回滚：{e}"));
        return rep;
    }

    let _ = db::set_meta(conn, "imported_from_brickdeck", "1");
    rep
}
