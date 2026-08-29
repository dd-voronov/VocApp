use rusqlite::{params, Connection};
use std::path::PathBuf;
use tauri::AppHandle;

/// Human-readable CSV mirrors of every glossary, regenerated on any change.
/// Read-only by convention: outside edits are ignored (the canonical store
/// is SQLite). Documented in the folder's README.
const FOLDER_README: &str = "These CSV files are read-only mirrors of your VocApp glossaries.\n\
They are regenerated automatically whenever a glossary changes.\n\
Feel free to open, copy, or import them anywhere — but edits made here\n\
are NOT read back by VocApp (the app's own database is the source of truth).\n";

fn safe_filename(name: &str) -> String {
    name.chars()
        .map(|c| if c == '/' || c == ':' { '-' } else { c })
        .collect()
}

pub fn write_mirror(app: &AppHandle, conn: &Connection, glossary_id: i64) -> Result<(), String> {
    let dir = crate::db::mirror_dir(app);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let readme = dir.join("README.txt");
    if !readme.exists() {
        let _ = std::fs::write(&readme, FOLDER_README);
    }

    let name: String = conn
        .query_row("SELECT name FROM glossaries WHERE id=?1", params![glossary_id], |r| r.get(0))
        .map_err(|e| e.to_string())?;

    let mut stmt = conn
        .prepare(
            "SELECT term, translations, definition, transcription, synonyms, examples, notes, \
             status, created_at, last_reviewed_at FROM cards WHERE glossary_id=?1 ORDER BY created_at",
        )
        .map_err(|e| e.to_string())?;

    let tmp = dir.join(format!(".{}.csv.tmp", safe_filename(&name)));
    {
        let mut w = csv::Writer::from_path(&tmp).map_err(|e| e.to_string())?;
        w.write_record([
            "term",
            "translations",
            "definition",
            "transcription",
            "synonyms",
            "examples",
            "notes",
            "status",
            "added",
            "last_reviewed",
        ])
        .map_err(|e| e.to_string())?;

        let join = |json: String| -> String {
            serde_json::from_str::<Vec<String>>(&json)
                .unwrap_or_default()
                .join("; ")
        };
        let mut rows = stmt.query(params![glossary_id]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let translations: String = row.get(1).map_err(|e| e.to_string())?;
            let synonyms: String = row.get(4).map_err(|e| e.to_string())?;
            let examples: String = row.get(5).map_err(|e| e.to_string())?;
            w.write_record([
                row.get::<_, String>(0).map_err(|e| e.to_string())?,
                join(translations),
                row.get::<_, Option<String>>(2).map_err(|e| e.to_string())?.unwrap_or_default(),
                row.get::<_, Option<String>>(3).map_err(|e| e.to_string())?.unwrap_or_default(),
                join(synonyms),
                join(examples),
                row.get::<_, Option<String>>(6).map_err(|e| e.to_string())?.unwrap_or_default(),
                row.get::<_, String>(7).map_err(|e| e.to_string())?,
                row.get::<_, String>(8).map_err(|e| e.to_string())?,
                row.get::<_, Option<String>>(9).map_err(|e| e.to_string())?.unwrap_or_default(),
            ])
            .map_err(|e| e.to_string())?;
        }
        w.flush().map_err(|e| e.to_string())?;
    }
    // Atomic replace so a reader never sees a half-written file.
    let final_path = dir.join(format!("{}.csv", safe_filename(&name)));
    std::fs::rename(&tmp, &final_path).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn remove_mirror(app: &AppHandle, name: &str) {
    let path: PathBuf = crate::db::mirror_dir(app).join(format!("{}.csv", safe_filename(name)));
    let _ = std::fs::remove_file(path);
}
