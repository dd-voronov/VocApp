use chrono::{DateTime, Datelike, Duration, Local, Utc};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, State};

use crate::csv_mirror;
use crate::srs;

pub struct Db(pub Mutex<Connection>);

impl Db {
    /// Lock the connection, recovering from a poisoned mutex instead of
    /// panicking — one panicking command must not brick the DB for the session.
    pub fn conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS glossaries (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  source_lang TEXT NOT NULL,
  target_lang TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('translation','explanation','frontback','cloze','image')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY,
  glossary_id INTEGER NOT NULL REFERENCES glossaries(id) ON DELETE CASCADE,
  term TEXT NOT NULL,
  translations TEXT NOT NULL DEFAULT '[]',
  definition TEXT,
  transcription TEXT,
  synonyms TEXT NOT NULL DEFAULT '[]',
  examples TEXT NOT NULL DEFAULT '[]',
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','learning','learned')),
  ease REAL NOT NULL DEFAULT 2.5,
  interval_days REAL NOT NULL DEFAULT 0,
  due_at TEXT,
  last_reviewed_at TEXT,
  correct_count INTEGER NOT NULL DEFAULT 0,
  wrong_count INTEGER NOT NULL DEFAULT 0,
  learned_at TEXT,
  content TEXT
);
CREATE INDEX IF NOT EXISTS idx_cards_glossary ON cards(glossary_id);
CREATE INDEX IF NOT EXISTS idx_cards_due ON cards(due_at);
CREATE TABLE IF NOT EXISTS review_log (
  id INTEGER PRIMARY KEY,
  card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  reviewed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  mode TEXT NOT NULL,
  direction TEXT NOT NULL,
  correct INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT,
  mode TEXT NOT NULL,
  direction TEXT NOT NULL,
  cards_total INTEGER NOT NULL,
  cards_correct INTEGER
);
CREATE TABLE IF NOT EXISTS lookup_cache (
  key TEXT PRIMARY KEY,
  response TEXT NOT NULL,
  fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Collections / Notes layer (additive; parallel to the linguistic decks).
CREATE TABLE IF NOT EXISTS collections (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  cover_media TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS attributes (
  id INTEGER PRIMARY KEY,
  collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  atype TEXT NOT NULL CHECK (atype IN ('text','longtext','image','audio','number','link')),
  is_key INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_attributes_collection ON attributes(collection_id);
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY,
  collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_notes_collection ON notes(collection_id);
CREATE TABLE IF NOT EXISTS note_values (
  note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  attribute_id INTEGER NOT NULL REFERENCES attributes(id) ON DELETE CASCADE,
  value TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (note_id, attribute_id)
);
"#;

pub fn init(app: &AppHandle) -> Result<Connection, String> {
    let dir = crate::storage::data_root(app);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let conn = Connection::open(dir.join("vocapp.db")).map_err(|e| e.to_string())?;
    conn.execute_batch("PRAGMA foreign_keys = ON;")
        .map_err(|e| e.to_string())?;
    conn.execute_batch(SCHEMA).map_err(|e| e.to_string())?;
    migrate(&conn);
    Ok(conn)
}

/// In-place migrations for databases created by older versions.
fn migrate(conn: &Connection) {
    // v0.2: cards.content JSON column for the frontback/cloze/image kinds.
    let has_content = conn
        .prepare("SELECT 1 FROM pragma_table_info('cards') WHERE name='content'")
        .and_then(|mut s| s.exists([]))
        .unwrap_or(false);
    if !has_content {
        let _ = conn.execute("ALTER TABLE cards ADD COLUMN content TEXT", []);
    }
    // v0.2: widen the glossaries.kind CHECK (SQLite requires a table rebuild).
    let sql: String = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='glossaries'",
            [],
            |r| r.get(0),
        )
        .unwrap_or_default();
    if !sql.contains("frontback") {
        let _ = conn.execute_batch(
            "PRAGMA foreign_keys=OFF;
             BEGIN;
             CREATE TABLE glossaries_new (
               id INTEGER PRIMARY KEY,
               name TEXT NOT NULL UNIQUE,
               source_lang TEXT NOT NULL,
               target_lang TEXT NOT NULL,
               kind TEXT NOT NULL CHECK (kind IN ('translation','explanation','frontback','cloze','image')),
               created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
             );
             INSERT INTO glossaries_new SELECT id, name, source_lang, target_lang, kind, created_at FROM glossaries;
             DROP TABLE glossaries;
             ALTER TABLE glossaries_new RENAME TO glossaries;
             COMMIT;
             PRAGMA foreign_keys=ON;",
        );
    }
    // v0.3: Collections layer — link a derived deck to its source collection
    // (recipe = which attributes map to front/back/context), and link a
    // materialized card to its source note. All nullable: existing decks and
    // standalone cards keep NULL and are untouched.
    add_column_if_missing(conn, "glossaries", "collection_id", "INTEGER");
    add_column_if_missing(conn, "glossaries", "recipe", "TEXT");
    add_column_if_missing(conn, "cards", "note_id", "INTEGER");
    // v0.3: a deck can be paused — hidden from the due counter and Study until
    // resumed, its schedule frozen. Existing decks default to active (0).
    add_column_if_missing(conn, "glossaries", "paused", "INTEGER NOT NULL DEFAULT 0");
}

/// ALTER TABLE ... ADD COLUMN, guarded so it runs at most once.
fn add_column_if_missing(conn: &Connection, table: &str, column: &str, decl: &str) {
    let exists = conn
        .prepare(&format!("SELECT 1 FROM pragma_table_info('{table}') WHERE name=?1"))
        .and_then(|mut s| s.exists([column]))
        .unwrap_or(false);
    if !exists {
        let _ = conn.execute(&format!("ALTER TABLE {table} ADD COLUMN {column} {decl}"), []);
    }
}

// ---------- models ----------

#[derive(Serialize, Deserialize, Clone)]
pub struct Glossary {
    pub id: i64,
    pub name: String,
    pub source_lang: String,
    pub target_lang: String,
    pub kind: String,
    pub created_at: String,
    pub total_cards: i64,
    pub new_cards: i64,
    pub learning_cards: i64,
    pub learned_cards: i64,
    pub due_cards: i64,
    pub paused: bool,
    /// When the most recent card was added (MAX cards.created_at); None if empty.
    pub last_card_added_at: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Card {
    pub id: i64,
    pub glossary_id: i64,
    pub term: String,
    pub translations: Vec<String>,
    pub definition: Option<String>,
    pub transcription: Option<String>,
    pub synonyms: Vec<String>,
    pub examples: Vec<String>,
    pub notes: Option<String>,
    pub created_at: String,
    pub status: String,
    pub ease: f64,
    pub interval_days: f64,
    pub due_at: Option<String>,
    pub last_reviewed_at: Option<String>,
    pub correct_count: i64,
    pub wrong_count: i64,
    pub learned_at: Option<String>,
    /// JSON payload for frontback/cloze/image kinds (null otherwise).
    pub content: Option<String>,
}

#[derive(Deserialize)]
pub struct NewCard {
    pub glossary_id: i64,
    pub term: String,
    pub translations: Vec<String>,
    pub definition: Option<String>,
    pub transcription: Option<String>,
    pub synonyms: Vec<String>,
    pub examples: Vec<String>,
    pub notes: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
}

#[derive(Serialize)]
pub struct Stats {
    pub streak_days: i64,
    pub reviews_per_day: Vec<DayCount>,
    pub learned_this_month: i64,
    pub learned_this_year: i64,
    pub learned_all_time: i64,
    pub total_cards: i64,
    pub due_now: i64,
}

#[derive(Serialize)]
pub struct DayCount {
    pub date: String,
    pub count: i64,
}

fn row_to_card(row: &rusqlite::Row) -> rusqlite::Result<Card> {
    let translations: String = row.get("translations")?;
    let synonyms: String = row.get("synonyms")?;
    let examples: String = row.get("examples")?;
    Ok(Card {
        id: row.get("id")?,
        glossary_id: row.get("glossary_id")?,
        term: row.get("term")?,
        translations: serde_json::from_str(&translations).unwrap_or_default(),
        definition: row.get("definition")?,
        transcription: row.get("transcription")?,
        synonyms: serde_json::from_str(&synonyms).unwrap_or_default(),
        examples: serde_json::from_str(&examples).unwrap_or_default(),
        notes: row.get("notes")?,
        created_at: row.get("created_at")?,
        status: row.get("status")?,
        ease: row.get("ease")?,
        interval_days: row.get("interval_days")?,
        due_at: row.get("due_at")?,
        last_reviewed_at: row.get("last_reviewed_at")?,
        correct_count: row.get("correct_count")?,
        wrong_count: row.get("wrong_count")?,
        learned_at: row.get("learned_at")?,
        content: row.get("content")?,
    })
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn mirror(app: &AppHandle, conn: &Connection, glossary_id: i64) {
    if let Err(e) = csv_mirror::write_mirror(app, conn, glossary_id) {
        eprintln!("csv mirror failed for glossary {glossary_id}: {e}");
    }
}

/// For sibling modules (e.g. the Anki importer) that write cards directly.
pub fn mirror_public(app: &AppHandle, conn: &Connection, glossary_id: i64) {
    mirror(app, conn, glossary_id);
}

// ---------- glossary commands ----------

#[tauri::command]
pub fn list_glossaries(db: State<Db>) -> Result<Vec<Glossary>, String> {
    let conn = db.conn();
    let now = now_iso();
    let mut stmt = conn
        .prepare(
            "SELECT g.*, \
             (SELECT COUNT(*) FROM cards c WHERE c.glossary_id = g.id) AS total, \
             (SELECT COUNT(*) FROM cards c WHERE c.glossary_id = g.id AND c.status='new') AS new_c, \
             (SELECT COUNT(*) FROM cards c WHERE c.glossary_id = g.id AND c.status='learning') AS learning_c, \
             (SELECT COUNT(*) FROM cards c WHERE c.glossary_id = g.id AND c.status='learned') AS learned_c, \
             (SELECT COUNT(*) FROM cards c WHERE c.glossary_id = g.id AND (c.due_at IS NULL OR c.due_at <= ?1)) AS due_c, \
             (SELECT MAX(c.created_at) FROM cards c WHERE c.glossary_id = g.id) AS last_card \
             FROM glossaries g ORDER BY g.name",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![now], |row| {
            Ok(Glossary {
                id: row.get("id")?,
                name: row.get("name")?,
                source_lang: row.get("source_lang")?,
                target_lang: row.get("target_lang")?,
                kind: row.get("kind")?,
                created_at: row.get("created_at")?,
                total_cards: row.get("total")?,
                new_cards: row.get("new_c")?,
                learning_cards: row.get("learning_c")?,
                learned_cards: row.get("learned_c")?,
                due_cards: row.get("due_c")?,
                paused: row.get::<_, i64>("paused")? != 0,
                last_card_added_at: row.get("last_card")?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_glossary(
    app: AppHandle,
    db: State<Db>,
    name: String,
    source_lang: String,
    target_lang: String,
    kind: String,
) -> Result<i64, String> {
    let conn = db.conn();
    conn.execute(
        "INSERT INTO glossaries (name, source_lang, target_lang, kind) VALUES (?1, ?2, ?3, ?4)",
        params![name.trim(), source_lang, target_lang, kind],
    )
    .map_err(|e| e.to_string())?;
    let id = conn.last_insert_rowid();
    mirror(&app, &conn, id);
    Ok(id)
}

#[tauri::command]
pub fn rename_glossary(app: AppHandle, db: State<Db>, id: i64, name: String) -> Result<(), String> {
    let conn = db.conn();
    let old_name: String = conn
        .query_row("SELECT name FROM glossaries WHERE id=?1", params![id], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    conn.execute("UPDATE glossaries SET name=?1 WHERE id=?2", params![name.trim(), id])
        .map_err(|e| e.to_string())?;
    csv_mirror::remove_mirror(&app, &old_name);
    mirror(&app, &conn, id);
    Ok(())
}

#[tauri::command]
pub fn delete_glossary(app: AppHandle, db: State<Db>, id: i64) -> Result<(), String> {
    let conn = db.conn();
    let name: String = conn
        .query_row("SELECT name FROM glossaries WHERE id=?1", params![id], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM glossaries WHERE id=?1", params![id])
        .map_err(|e| e.to_string())?;
    csv_mirror::remove_mirror(&app, &name);
    Ok(())
}

// ---------- card commands ----------

#[tauri::command]
pub fn list_cards(db: State<Db>, glossary_id: i64) -> Result<Vec<Card>, String> {
    let conn = db.conn();
    let mut stmt = conn
        .prepare("SELECT * FROM cards WHERE glossary_id=?1 ORDER BY created_at DESC")
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map(params![glossary_id], row_to_card).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_card(app: AppHandle, db: State<Db>, card: NewCard) -> Result<i64, String> {
    let conn = db.conn();
    // Duplicate guard: same term (case-insensitive) in the same glossary.
    let dup: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM cards WHERE glossary_id=?1 AND lower(term)=lower(?2)",
            params![card.glossary_id, card.term.trim()],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if dup > 0 {
        return Err(format!("\"{}\" is already in this glossary", card.term.trim()));
    }
    conn.execute(
        "INSERT INTO cards (glossary_id, term, translations, definition, transcription, synonyms, examples, notes, due_at, content) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            card.glossary_id,
            card.term.trim(),
            serde_json::to_string(&card.translations).unwrap(),
            card.definition,
            card.transcription,
            serde_json::to_string(&card.synonyms).unwrap(),
            serde_json::to_string(&card.examples).unwrap(),
            card.notes,
            now_iso(), // new cards are due immediately
            card.content,
        ],
    )
    .map_err(|e| e.to_string())?;
    let id = conn.last_insert_rowid();
    mirror(&app, &conn, card.glossary_id);
    Ok(id)
}

#[derive(Deserialize)]
pub struct CardUpdate {
    pub id: i64,
    pub term: String,
    pub translations: Vec<String>,
    pub definition: Option<String>,
    pub transcription: Option<String>,
    pub synonyms: Vec<String>,
    pub examples: Vec<String>,
    pub notes: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
}

#[tauri::command]
pub fn update_card(app: AppHandle, db: State<Db>, card: CardUpdate) -> Result<(), String> {
    let conn = db.conn();
    conn.execute(
        "UPDATE cards SET term=?1, translations=?2, definition=?3, transcription=?4, synonyms=?5, examples=?6, notes=?7, \
         content=COALESCE(?8, content) WHERE id=?9",
        params![
            card.term.trim(),
            serde_json::to_string(&card.translations).unwrap(),
            card.definition,
            card.transcription,
            serde_json::to_string(&card.synonyms).unwrap(),
            serde_json::to_string(&card.examples).unwrap(),
            card.notes,
            card.content,
            card.id,
        ],
    )
    .map_err(|e| e.to_string())?;
    let gid: i64 = conn
        .query_row("SELECT glossary_id FROM cards WHERE id=?1", params![card.id], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    mirror(&app, &conn, gid);
    Ok(())
}

#[tauri::command]
pub fn delete_card(app: AppHandle, db: State<Db>, id: i64) -> Result<(), String> {
    let conn = db.conn();
    let gid: i64 = conn
        .query_row("SELECT glossary_id FROM cards WHERE id=?1", params![id], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM cards WHERE id=?1", params![id])
        .map_err(|e| e.to_string())?;
    mirror(&app, &conn, gid);
    Ok(())
}

fn glossaries_of(conn: &rusqlite::Connection, ids: &[i64]) -> Vec<i64> {
    let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!("SELECT DISTINCT glossary_id FROM cards WHERE id IN ({placeholders})");
    conn.prepare(&sql)
        .and_then(|mut stmt| {
            stmt.query_map(rusqlite::params_from_iter(ids.iter()), |r| r.get::<_, i64>(0))
                .and_then(|rows| rows.collect())
        })
        .unwrap_or_default()
}

/// Back to a brand-new card: schedule, status, and counters as if just added
/// (due immediately). The review_log history is kept.
#[tauri::command]
pub fn reset_cards(app: AppHandle, db: State<Db>, ids: Vec<i64>) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let conn = db.conn();
    let gids = glossaries_of(&conn, &ids);
    let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!(
        "UPDATE cards SET ease=2.5, interval_days=0, status='new', due_at=?, \
         last_reviewed_at=NULL, correct_count=0, wrong_count=0, learned_at=NULL \
         WHERE id IN ({placeholders})"
    );
    let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(now_iso())];
    params_vec.extend(ids.iter().map(|id| Box::new(*id) as Box<dyn rusqlite::ToSql>));
    conn.execute(&sql, rusqlite::params_from_iter(params_vec.iter().map(|b| b.as_ref())))
        .map_err(|e| e.to_string())?;
    for gid in gids {
        mirror(&app, &conn, gid);
    }
    Ok(())
}

/// The configured "new cards per day" drip rate — how many fresh cards become
/// due each day. Shared by Anki import, collection decks, and deck reset.
pub fn new_per_day(conn: &Connection) -> i64 {
    get_setting(conn, "import_new_per_day")
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(10)
}

/// Re-drip a specific set of cards: assign due dates in random order so that
/// `per_day` of them become due each day, starting today. Only `due_at` is
/// rewritten — a card's position in the deck (its created_at/rowid) is
/// untouched, so the *schedule* is shuffled, not the list. This is what stops a
/// source-sorted deck (e.g. flags A→Z) from feeding all the A's on day one.
pub fn drip_card_ids(conn: &Connection, ids: &[i64], per_day: i64) {
    if ids.is_empty() {
        return;
    }
    let per_day = per_day.max(1);
    let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    // Shuffle in SQL (ROW_NUMBER over RANDOM()), batch by rank / per_day, and
    // set due_at = today + batch days. UPDATE ... FROM a CTE (SQLite ≥ 3.33).
    // strftime is fed a canonical "YYYY-MM-DD HH:MM:SS.SSS" string (SQLite's
    // date parser rejects the trailing 'Z'); the output format re-adds the
    // T…Z so due_at matches the RFC3339 shape stored everywhere else.
    let sql = format!(
        "WITH ordered AS ( \
           SELECT id, (ROW_NUMBER() OVER (ORDER BY RANDOM()) - 1) AS rn \
           FROM cards WHERE id IN ({placeholders}) \
         ) \
         UPDATE cards \
         SET due_at = strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || (o.rn / ?) || ' days') \
         FROM ordered o WHERE cards.id = o.id"
    );
    let now_sql = now_iso().replace('T', " ");
    let now_sql = now_sql.trim_end_matches('Z').to_string();
    let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> = ids
        .iter()
        .map(|id| Box::new(*id) as Box<dyn rusqlite::ToSql>)
        .collect();
    params_vec.push(Box::new(now_sql));
    params_vec.push(Box::new(per_day));
    let _ = conn.execute(&sql, rusqlite::params_from_iter(params_vec.iter().map(|b| b.as_ref())));
}

/// Reset a whole deck back to "brand new" and drip it out `new_per_day` cards a
/// day (shuffled). `only_due=false` (hard reset) hits every card; `only_due=true`
/// (soft reset) touches only the cards that are currently due, spreading that
/// backlog into the future while leaving not-yet-due cards on their schedule.
/// review_log history is kept — resetting a deck doesn't rewrite past activity.
#[tauri::command]
pub fn reset_deck(app: AppHandle, db: State<Db>, glossary_id: i64, only_due: bool) -> Result<(), String> {
    let conn = db.conn();
    // Which cards to touch. For soft reset, identify the currently-due set by
    // their *existing* due_at (the reset below deliberately leaves due_at alone
    // so this filter still sees the original schedule).
    let due_filter = if only_due { "AND (due_at IS NULL OR due_at <= ?2)" } else { "" };
    let ids: Vec<i64> = {
        let sql = format!("SELECT id FROM cards WHERE glossary_id=?1 {due_filter}");
        let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(glossary_id)];
        if only_due {
            params_vec.push(Box::new(now_iso()));
        }
        conn.prepare(&sql)
            .and_then(|mut s| {
                s.query_map(
                    rusqlite::params_from_iter(params_vec.iter().map(|b| b.as_ref())),
                    |r| r.get::<_, i64>(0),
                )
                .and_then(|rows| rows.collect())
            })
            .map_err(|e| e.to_string())?
    };
    if ids.is_empty() {
        return Ok(());
    }
    let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    conn.execute(
        &format!(
            "UPDATE cards SET ease=2.5, interval_days=0, status='new', \
             last_reviewed_at=NULL, correct_count=0, wrong_count=0, learned_at=NULL \
             WHERE id IN ({placeholders})"
        ),
        rusqlite::params_from_iter(ids.iter()),
    )
    .map_err(|e| e.to_string())?;
    drip_card_ids(&conn, &ids, new_per_day(&conn));
    mirror(&app, &conn, glossary_id);
    Ok(())
}

/// Pause / resume a deck. A paused deck is dropped from the due counter and the
/// Study/Practice pools; its cards' schedules are frozen (nothing accrues) until
/// it's resumed.
#[tauri::command]
pub fn set_deck_paused(db: State<Db>, glossary_id: i64, paused: bool) -> Result<(), String> {
    db.conn()
        .execute(
            "UPDATE glossaries SET paused=?2 WHERE id=?1",
            params![glossary_id, paused as i64],
        )
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn delete_cards(app: AppHandle, db: State<Db>, ids: Vec<i64>) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let conn = db.conn();
    let gids = glossaries_of(&conn, &ids);
    let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!("DELETE FROM cards WHERE id IN ({placeholders})");
    conn.execute(&sql, rusqlite::params_from_iter(ids.iter()))
        .map_err(|e| e.to_string())?;
    for gid in gids {
        mirror(&app, &conn, gid);
    }
    Ok(())
}

#[tauri::command]
pub fn move_card(app: AppHandle, db: State<Db>, id: i64, glossary_id: i64) -> Result<(), String> {
    let conn = db.conn();
    let old_gid: i64 = conn
        .query_row("SELECT glossary_id FROM cards WHERE id=?1", params![id], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    conn.execute("UPDATE cards SET glossary_id=?1 WHERE id=?2", params![glossary_id, id])
        .map_err(|e| e.to_string())?;
    mirror(&app, &conn, old_gid);
    mirror(&app, &conn, glossary_id);
    Ok(())
}

/// Guard shared by bulk move/copy: every source card's deck must be the same
/// kind as the destination (translation → translation, etc.). Cards carry no
/// kind of their own, so a cross-kind move would render as the wrong shape.
fn assert_same_kind(conn: &Connection, ids: &[i64], target_gid: i64) -> Result<(), String> {
    let target_kind: String = conn
        .query_row("SELECT kind FROM glossaries WHERE id=?1", params![target_gid], |r| r.get(0))
        .map_err(|_| "destination deck not found".to_string())?;
    let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!(
        "SELECT COUNT(*) FROM cards c JOIN glossaries g ON g.id = c.glossary_id \
         WHERE c.id IN ({placeholders}) AND g.kind <> ?"
    );
    let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> =
        ids.iter().map(|id| Box::new(*id) as Box<dyn rusqlite::ToSql>).collect();
    params_vec.push(Box::new(target_kind));
    let mismatched: i64 = conn
        .query_row(
            &sql,
            rusqlite::params_from_iter(params_vec.iter().map(|b| b.as_ref())),
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if mismatched > 0 {
        return Err("Cards can only be moved to a deck of the same type".into());
    }
    Ok(())
}

/// Move cards to another deck of the same kind, carrying their schedule, stats
/// and due date verbatim (a plain re-parenting — the rows are untouched).
#[tauri::command]
pub fn move_cards(app: AppHandle, db: State<Db>, ids: Vec<i64>, glossary_id: i64) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let conn = db.conn();
    assert_same_kind(&conn, &ids, glossary_id)?;
    let source_gids = glossaries_of(&conn, &ids);
    let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!("UPDATE cards SET glossary_id=? WHERE id IN ({placeholders})");
    let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(glossary_id)];
    params_vec.extend(ids.iter().map(|id| Box::new(*id) as Box<dyn rusqlite::ToSql>));
    conn.execute(&sql, rusqlite::params_from_iter(params_vec.iter().map(|b| b.as_ref())))
        .map_err(|e| e.to_string())?;
    for gid in source_gids {
        mirror(&app, &conn, gid);
    }
    mirror(&app, &conn, glossary_id);
    Ok(())
}

/// Copy cards into another deck of the same kind. The duplicates carry the same
/// schedule, stats and due date, but are standalone (note_id dropped — a copy
/// isn't tied to a collection note) and leave the originals in place.
#[tauri::command]
pub fn copy_cards(app: AppHandle, db: State<Db>, ids: Vec<i64>, glossary_id: i64) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let conn = db.conn();
    assert_same_kind(&conn, &ids, glossary_id)?;
    let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!(
        "INSERT INTO cards (glossary_id, term, translations, definition, transcription, \
           synonyms, examples, notes, created_at, status, ease, interval_days, due_at, \
           last_reviewed_at, correct_count, wrong_count, learned_at, content) \
         SELECT ?, term, translations, definition, transcription, synonyms, examples, notes, \
           created_at, status, ease, interval_days, due_at, last_reviewed_at, correct_count, \
           wrong_count, learned_at, content \
         FROM cards WHERE id IN ({placeholders})"
    );
    let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(glossary_id)];
    params_vec.extend(ids.iter().map(|id| Box::new(*id) as Box<dyn rusqlite::ToSql>));
    conn.execute(&sql, rusqlite::params_from_iter(params_vec.iter().map(|b| b.as_ref())))
        .map_err(|e| e.to_string())?;
    mirror(&app, &conn, glossary_id);
    Ok(())
}

// ---------- study commands ----------

#[tauri::command]
pub fn get_due_cards(db: State<Db>, glossary_ids: Vec<i64>, limit: i64) -> Result<Vec<Card>, String> {
    let conn = db.conn();
    if glossary_ids.is_empty() {
        return Ok(vec![]);
    }
    let placeholders = glossary_ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    // RANDOM() gives the randomized draw: two consecutive runs over the same
    // due pool serve different subsets.
    let sql = format!(
        "SELECT * FROM cards WHERE glossary_id IN ({placeholders}) \
         AND glossary_id NOT IN (SELECT id FROM glossaries WHERE paused=1) \
         AND (due_at IS NULL OR due_at <= ?) ORDER BY RANDOM() LIMIT ?"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> = glossary_ids
        .iter()
        .map(|id| Box::new(*id) as Box<dyn rusqlite::ToSql>)
        .collect();
    params_vec.push(Box::new(now_iso()));
    params_vec.push(Box::new(limit));
    let rows = stmt
        .query_map(rusqlite::params_from_iter(params_vec.iter().map(|b| b.as_ref())), row_to_card)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

/// Practice draw for when nothing is due: the cards that have gone the
/// longest without a review (never-reviewed first). Grading applies the
/// normal SM-2 schedule ("review ahead").
#[tauri::command]
pub fn get_practice_cards(db: State<Db>, glossary_ids: Vec<i64>, limit: i64) -> Result<Vec<Card>, String> {
    let conn = db.conn();
    if glossary_ids.is_empty() {
        return Ok(vec![]);
    }
    let placeholders = glossary_ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!(
        "SELECT * FROM cards WHERE glossary_id IN ({placeholders}) \
         AND glossary_id NOT IN (SELECT id FROM glossaries WHERE paused=1) \
         ORDER BY (last_reviewed_at IS NOT NULL), last_reviewed_at ASC LIMIT ?"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> = glossary_ids
        .iter()
        .map(|id| Box::new(*id) as Box<dyn rusqlite::ToSql>)
        .collect();
    params_vec.push(Box::new(limit));
    let rows = stmt
        .query_map(rusqlite::params_from_iter(params_vec.iter().map(|b| b.as_ref())), row_to_card)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn grade_card(
    app: AppHandle,
    db: State<Db>,
    card_id: i64,
    grade: String,
    mode: String,
    direction: String,
) -> Result<Card, String> {
    let grade = srs::Grade::parse(&grade)?;
    let conn = db.conn();
    let (ease, interval, learned_at, gid): (f64, f64, Option<String>, i64) = conn
        .query_row(
            "SELECT ease, interval_days, learned_at, glossary_id FROM cards WHERE id=?1",
            params![card_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .map_err(|e| e.to_string())?;
    let now = Utc::now();
    let s = srs::apply_grade(ease, interval, grade, now);
    let new_learned_at = if s.learned && learned_at.is_none() {
        Some(now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
    } else {
        learned_at
    };
    conn.execute(
        "UPDATE cards SET ease=?1, interval_days=?2, status=?3, due_at=?4, last_reviewed_at=?5, \
         correct_count = correct_count + ?6, wrong_count = wrong_count + ?7, learned_at=?8 WHERE id=?9",
        params![
            s.ease,
            s.interval_days,
            s.status,
            s.due_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            if grade.correct() { 1 } else { 0 },
            if grade.correct() { 0 } else { 1 },
            new_learned_at,
            card_id,
        ],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO review_log (card_id, mode, direction, correct) VALUES (?1, ?2, ?3, ?4)",
        params![card_id, mode, direction, grade.correct() as i64],
    )
    .map_err(|e| e.to_string())?;
    mirror(&app, &conn, gid);
    let card = conn
        .query_row("SELECT * FROM cards WHERE id=?1", params![card_id], row_to_card)
        .map_err(|e| e.to_string())?;
    Ok(card)
}

#[tauri::command]
pub fn start_session(db: State<Db>, mode: String, direction: String, cards_total: i64) -> Result<i64, String> {
    let conn = db.conn();
    conn.execute(
        "INSERT INTO sessions (mode, direction, cards_total) VALUES (?1, ?2, ?3)",
        params![mode, direction, cards_total],
    )
    .map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

#[tauri::command]
pub fn finish_session(db: State<Db>, session_id: i64, cards_correct: i64) -> Result<(), String> {
    let conn = db.conn();
    conn.execute(
        "UPDATE sessions SET finished_at=?1, cards_correct=?2 WHERE id=?3",
        params![now_iso(), cards_correct, session_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------- stats ----------

pub fn due_count(conn: &Connection) -> i64 {
    conn.query_row(
        "SELECT COUNT(*) FROM cards c JOIN glossaries g ON g.id = c.glossary_id \
         WHERE g.paused = 0 AND (c.due_at IS NULL OR c.due_at <= ?1)",
        params![now_iso()],
        |r| r.get(0),
    )
    .unwrap_or(0)
}

#[tauri::command]
pub fn get_due_count(db: State<Db>) -> Result<i64, String> {
    let conn = db.conn();
    Ok(due_count(&conn))
}

#[tauri::command]
pub fn get_stats(db: State<Db>) -> Result<Stats, String> {
    let conn = db.conn();

    // Reviews per local day, last 30 days.
    let mut stmt = conn
        .prepare(
            "SELECT date(reviewed_at, 'localtime') AS d, COUNT(*) FROM review_log \
             WHERE reviewed_at >= datetime('now', '-30 days') GROUP BY d ORDER BY d",
        )
        .map_err(|e| e.to_string())?;
    let reviews: Vec<DayCount> = stmt
        .query_map([], |r| Ok(DayCount { date: r.get(0)?, count: r.get(1)? }))
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();

    // Streak: consecutive local days with a finished session, counting back
    // from today (today itself doesn't break the streak if not yet studied).
    let mut stmt = conn
        .prepare("SELECT DISTINCT date(finished_at, 'localtime') FROM sessions WHERE finished_at IS NOT NULL ORDER BY 1 DESC")
        .map_err(|e| e.to_string())?;
    let days: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();
    let mut streak = 0i64;
    let today = Local::now().date_naive();
    let mut expected = today;
    for d in &days {
        let day = chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").map_err(|e| e.to_string())?;
        if day == expected {
            streak += 1;
            expected -= Duration::days(1);
        } else if streak == 0 && day == today - Duration::days(1) {
            // No session today yet; streak continues from yesterday.
            streak += 1;
            expected = day - Duration::days(1);
        } else {
            break;
        }
    }

    let learned_since = |since: DateTime<Utc>| -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM cards WHERE learned_at IS NOT NULL AND learned_at >= ?1",
            params![since.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)],
            |r| r.get(0),
        )
        .unwrap_or(0)
    };
    let now_local = Local::now();
    let month_start = now_local
        .date_naive()
        .with_day(1)
        .unwrap()
        .and_hms_opt(0, 0, 0)
        .unwrap()
        .and_local_timezone(Local)
        .unwrap()
        .with_timezone(&Utc);
    let year_start = now_local
        .date_naive()
        .with_month(1)
        .unwrap()
        .with_day(1)
        .unwrap()
        .and_hms_opt(0, 0, 0)
        .unwrap()
        .and_local_timezone(Local)
        .unwrap()
        .with_timezone(&Utc);

    let learned_all: i64 = conn
        .query_row("SELECT COUNT(*) FROM cards WHERE learned_at IS NOT NULL", [], |r| r.get(0))
        .unwrap_or(0);
    let total: i64 = conn
        .query_row("SELECT COUNT(*) FROM cards", [], |r| r.get(0))
        .unwrap_or(0);

    Ok(Stats {
        streak_days: streak,
        reviews_per_day: reviews,
        learned_this_month: learned_since(month_start),
        learned_this_year: learned_since(year_start),
        learned_all_time: learned_all,
        total_cards: total,
        due_now: due_count(&conn),
    })
}

// ---------- settings ----------

pub fn get_setting(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT value FROM settings WHERE key=?1", params![key], |r| r.get(0))
        .ok()
}

pub fn set_setting_internal(conn: &Connection, key: &str, value: &str) {
    let _ = conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2) \
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, value],
    );
}

#[tauri::command]
pub fn get_settings(db: State<Db>) -> Result<std::collections::HashMap<String, String>, String> {
    let conn = db.conn();
    let mut stmt = conn.prepare("SELECT key, value FROM settings").map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?;
    Ok(rows.filter_map(Result::ok).collect())
}

#[tauri::command]
pub fn set_setting(db: State<Db>, key: String, value: String) -> Result<(), String> {
    let conn = db.conn();
    set_setting_internal(&conn, &key, &value);
    Ok(())
}

// ---------- lookup cache (used by lookup module) ----------

pub fn cache_get(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT response FROM lookup_cache WHERE key=?1", params![key], |r| r.get(0))
        .ok()
}

pub fn cache_put(conn: &Connection, key: &str, response: &str) {
    let _ = conn.execute(
        "INSERT INTO lookup_cache (key, response) VALUES (?1, ?2) \
         ON CONFLICT(key) DO UPDATE SET response=excluded.response, fetched_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        params![key, response],
    );
}

// ---------- mirror helpers used elsewhere ----------

pub fn mirror_dir(app: &AppHandle) -> PathBuf {
    crate::storage::mirror_dir(app)
}

#[cfg(test)]
mod drip_tests {
    use super::*;

    #[test]
    fn drip_spreads_cards_into_shuffled_daily_batches() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        conn.execute(
            "INSERT INTO glossaries (id, name, source_lang, target_lang, kind) \
             VALUES (1, 'deck', '', '', 'frontback')",
            [],
        )
        .unwrap();
        let ids: Vec<i64> = (0..25)
            .map(|i| {
                conn.execute("INSERT INTO cards (glossary_id, term) VALUES (1, ?1)", params![format!("c{i}")])
                    .unwrap();
                conn.last_insert_rowid()
            })
            .collect();

        drip_card_ids(&conn, &ids, 10);

        // Every card got a due date; they fall into ceil(25/10)=3 day-buckets
        // sized 10 / 10 / 5 (order within a bucket is randomized).
        let dates: Vec<String> = conn
            .prepare("SELECT substr(due_at, 1, 10) FROM cards")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(dates.len(), 25);
        let mut counts = std::collections::BTreeMap::new();
        for d in dates {
            *counts.entry(d).or_insert(0) += 1;
        }
        let mut sizes: Vec<i32> = counts.values().copied().collect();
        sizes.sort_unstable();
        assert_eq!(sizes, vec![5, 10, 10]);
    }

    #[test]
    fn drip_empty_is_noop() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        drip_card_ids(&conn, &[], 10); // must not panic / error
    }
}
