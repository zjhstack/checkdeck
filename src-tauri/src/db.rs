// CheckDeck 数据层
//
// 设计原则（与 BrickDeck 一致的三态纪律，但这里更简单）：
//   · 只存"事实"：谁在哪一项、哪个周期、点过完成。
//   · **不做"定时清零"**。周期用 period 键表达：
//       daily   → 2026-12-06
//       weekly  → 2026-W49
//       monthly → 2026-12
//       none    → once（长期，不重置）
//     换一天/一周/一月，查询键就变了 → 界面自然全部回到"未完成"，
//     而历史记录一条不丢。这比"每天凌晨跑一次 UPDATE 清零"可靠得多：
//     关机、休眠、跨时区、程序没开，都不会漏跑或错清。

use std::sync::Mutex;

use rusqlite::{Connection, Result as SqlResult};
use serde::{Deserialize, Serialize};

pub struct Db(pub Mutex<Connection>);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Game {
    pub id: i64,
    pub name: String,
    pub sort: i64,
}

/// 账号（游戏登录账号 / 通行证 · 区服的组合）
///
/// label 沿用旧库格式（`1001 · 白银区` = 通行证号 · 区服）。
/// **注意**：授权码不在这里，见 `Passport` —— 同一个通行证换区服，码是同一个。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Account {
    pub id: i64,
    pub game_id: i64,
    pub label: String,
    pub note: String,
    pub sort: i64,
    /// 月卡到期时间（epoch ms）；NULL = 还没登记，**不要当成 0 天**。
    /// 挂在「通行证 · 区服」这一层：月卡按区买，同一个通行证换区不通用。
    pub month_card_until: Option<i64>,
}

/// 通行证（账号本体）。
///
/// 授权码挂这一层而不是「通行证 · 区服」那一层：用户的原话是
/// 「账号授权码是通用的，不管换哪一个区，授权码都是一个」。
/// 所以 1002 下的白银区 / 青云区 / 雪岭区 共用一个码，填一次、改一次。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Passport {
    pub id: i64,
    pub game_id: i64,
    /// 通行证号，如 `1002`
    pub code: String,
    pub auth_code: String,
    pub note: String,
    pub sort: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Character {
    pub id: i64,
    pub game_id: i64,
    /// 所属账号 id。NULL = 还没归到任何账号（旧数据兜底）
    pub account_id: Option<i64>,
    /// 旧库带来的账号文本，仅作显示兜底，分组一律看 account_id
    pub account: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Item {
    pub id: i64,
    pub game_id: i64,
    pub name: String,
    /// daily | weekly | monthly | none
    pub cycle: String,
    pub sort: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Mark {
    pub item_id: i64,
    pub character_id: i64,
    pub period: String,
    pub done_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventRow {
    pub id: i64,
    pub game_id: Option<i64>,
    pub title: String,
    pub due_at: Option<i64>,
    pub note: String,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct State {
    pub games: Vec<Game>,
    pub accounts: Vec<Account>,
    pub passports: Vec<Passport>,
    pub characters: Vec<Character>,
    pub items: Vec<Item>,
    pub marks: Vec<Mark>,
    pub events: Vec<EventRow>,
    /// 是否已从 BrickDeck 导入过（前端据此决定显示"一键迁移"还是在位数据）
    pub imported: bool,
}

pub fn ensure_schema(conn: &Connection) -> SqlResult<()> {
    conn.execute_batch(
        r#"
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS games (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0
);

-- 账号（通行证 · 区服）。一行 = 旧库里的一个「账号 + 区服」组合。
CREATE TABLE IF NOT EXISTS accounts (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id   INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  label     TEXT NOT NULL,
  note      TEXT NOT NULL DEFAULT '',
  sort      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_accounts_game ON accounts(game_id);

-- 通行证。授权码挂这里：同一个通行证换区服，码是同一个（用户实测口径）。
-- 主键 (game_id, code) 保证一个通行证在一个游戏里只有一份码。
CREATE TABLE IF NOT EXISTS passports (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id   INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  code      TEXT NOT NULL,
  auth_code TEXT NOT NULL DEFAULT '',
  note      TEXT NOT NULL DEFAULT '',
  sort      INTEGER NOT NULL DEFAULT 0,
  UNIQUE (game_id, code)
);

CREATE TABLE IF NOT EXISTS characters (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  account TEXT NOT NULL DEFAULT '',
  name    TEXT NOT NULL,
  sort    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS items (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  name    TEXT NOT NULL,
  cycle   TEXT NOT NULL DEFAULT 'daily'
          CHECK (cycle IN ('daily','weekly','monthly','none')),
  sort    INTEGER NOT NULL DEFAULT 0
);

-- 一条完成记录 = (打卡项, 角色, 周期键) 唯一。
-- 没有这一行就是"未完成"，不需要额外的 is_done 字段，也不会出现
-- "标记了但状态字段忘了改"的两份真相。
CREATE TABLE IF NOT EXISTS marks (
  item_id      INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  period       TEXT NOT NULL,
  done_at      INTEGER NOT NULL,
  PRIMARY KEY (item_id, character_id, period)
);
CREATE INDEX IF NOT EXISTS idx_marks_period ON marks(period);

CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id INTEGER REFERENCES games(id) ON DELETE SET NULL,
  title   TEXT NOT NULL,
  due_at  INTEGER,
  note    TEXT NOT NULL DEFAULT '',
  done    INTEGER NOT NULL DEFAULT 0
);
"#,
    )?;

    // characters.account_id 是 v1.1 才加的列。SQLite 的 ADD COLUMN 没有
    // IF NOT EXISTS，只能先查 pragma 再决定是否 ALTER —— 否则第二次启动就报错。
    if !has_column(conn, "characters", "account_id")? {
        conn.execute(
            "ALTER TABLE characters ADD COLUMN account_id INTEGER
             REFERENCES accounts(id) ON DELETE SET NULL",
            [],
        )?;
    }
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_characters_account ON characters(account_id)",
        [],
    )?;

    // accounts.auth_code 是上一版把授权码误挂在「通行证 · 区服」上时加的列。
    // 用户当场纠正：授权码按通行证通用，所以这列必须删掉 ——
    // 留着它就会有两份码，改了通行证上的、区服上那份还是旧的，界面会自相矛盾。
    if has_column(conn, "accounts", "auth_code")? {
        conn.execute("ALTER TABLE accounts DROP COLUMN auth_code", [])?;
    }

    // v1.2：每个「通行证 · 区服」的月卡到期日。NULL 表示没填，界面必须显示
    // 「设月卡」入口，绝不能伪装成"还剩 0 天"。
    if !has_column(conn, "accounts", "month_card_until")? {
        conn.execute("ALTER TABLE accounts ADD COLUMN month_card_until INTEGER", [])?;
    }

    Ok(())
}

fn has_column(conn: &Connection, table: &str, column: &str) -> SqlResult<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        let name: String = r.get(1)?;
        if name == column {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn get_meta(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT value FROM meta WHERE key=?1", [key], |r| r.get(0))
        .ok()
}

pub fn set_meta(conn: &Connection, key: &str, value: &str) -> SqlResult<()> {
    conn.execute(
        "INSERT INTO meta (key,value) VALUES (?1,?2)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [key, value],
    )?;
    Ok(())
}

pub fn load_state(conn: &Connection) -> SqlResult<State> {
    let games = conn
        .prepare("SELECT id,name,sort FROM games ORDER BY sort, id")?
        .query_map([], |r| {
            Ok(Game {
                id: r.get(0)?,
                name: r.get(1)?,
                sort: r.get(2)?,
            })
        })?
        .collect::<SqlResult<Vec<_>>>()?;

    let accounts = conn
        .prepare(
            "SELECT id,game_id,label,note,sort,month_card_until FROM accounts ORDER BY sort, id",
        )?
        .query_map([], |r| {
            Ok(Account {
                id: r.get(0)?,
                game_id: r.get(1)?,
                label: r.get(2)?,
                note: r.get(3)?,
                sort: r.get(4)?,
                month_card_until: r.get(5)?,
            })
        })?
        .collect::<SqlResult<Vec<_>>>()?;

    let passports = conn
        .prepare("SELECT id,game_id,code,auth_code,note,sort FROM passports ORDER BY sort, id")?
        .query_map([], |r| {
            Ok(Passport {
                id: r.get(0)?,
                game_id: r.get(1)?,
                code: r.get(2)?,
                auth_code: r.get(3)?,
                note: r.get(4)?,
                sort: r.get(5)?,
            })
        })?
        .collect::<SqlResult<Vec<_>>>()?;

    let characters = conn
        .prepare("SELECT id,game_id,account_id,account,name FROM characters ORDER BY sort, id")?
        .query_map([], |r| {
            Ok(Character {
                id: r.get(0)?,
                game_id: r.get(1)?,
                account_id: r.get(2)?,
                account: r.get(3)?,
                name: r.get(4)?,
            })
        })?
        .collect::<SqlResult<Vec<_>>>()?;

    let items = conn
        .prepare("SELECT id,game_id,name,cycle,sort FROM items ORDER BY sort, id")?
        .query_map([], |r| {
            Ok(Item {
                id: r.get(0)?,
                game_id: r.get(1)?,
                name: r.get(2)?,
                cycle: r.get(3)?,
                sort: r.get(4)?,
            })
        })?
        .collect::<SqlResult<Vec<_>>>()?;

    let marks = conn
        .prepare("SELECT item_id,character_id,period,done_at FROM marks")?
        .query_map([], |r| {
            Ok(Mark {
                item_id: r.get(0)?,
                character_id: r.get(1)?,
                period: r.get(2)?,
                done_at: r.get(3)?,
            })
        })?
        .collect::<SqlResult<Vec<_>>>()?;

    let events = conn
        .prepare("SELECT id,game_id,title,due_at,note,done FROM events ORDER BY (due_at IS NULL), due_at, id")?
        .query_map([], |r| {
            Ok(EventRow {
                id: r.get(0)?,
                game_id: r.get(1)?,
                title: r.get(2)?,
                due_at: r.get(3)?,
                note: r.get(4)?,
                done: r.get::<_, i64>(5)? != 0,
            })
        })?
        .collect::<SqlResult<Vec<_>>>()?;

    let imported = get_meta(conn, "imported_from_brickdeck").is_some();

    Ok(State { games, accounts, passports, characters, items, marks, events, imported })
}
