/// Import an Anki .apkg deck. The parsing is delegated to a Python sidecar
/// (`resources/anki_convert.py`) that uses the OFFICIAL `anki` PyPI package —
/// Anki's own importer — so every apkg format and its media handling come for
/// free. The sidecar runs from a private venv in `$APP_DATA/anki-env`,
/// bootstrapped on first use (requires python3 ≥ 3.10 on the machine).
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::db::{self, Db};
use crate::media;

#[derive(Deserialize)]
struct ConvertedNote {
    #[serde(rename = "type")]
    kind: String, // "structured" | "cloze"
    #[serde(default)]
    text: String, // cloze: the joined cloze HTML
    #[serde(default)]
    notetype: String, // structured: the Anki note-type name → collection name
    #[serde(default)]
    fields: Vec<String>, // structured: ordered attribute names
    #[serde(default)]
    values: Vec<String>, // structured: this note's value per field
}

#[derive(Deserialize)]
struct ConvertedDeck {
    deck_name: String,
    notes: Vec<ConvertedNote>,
}

#[derive(Serialize)]
pub struct ImportSummary {
    /// Names of cloze decks created (cloze note types).
    pub decks: Vec<String>,
    /// Names of collections created (one per non-cloze note type).
    pub collections: Vec<String>,
    pub cards: usize,
    pub notes: usize,
    pub media: usize,
}

fn progress(app: &AppHandle, msg: &str) {
    let _ = app.emit("import-progress", msg.to_string());
}

fn python3() -> Result<String, String> {
    for candidate in ["python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"] {
        if let Ok(out) = Command::new(candidate).arg("--version").output() {
            let v = String::from_utf8_lossy(&out.stdout).to_string()
                + &String::from_utf8_lossy(&out.stderr);
            // "Python 3.12.4" → (3, 12)
            if let Some(ver) = v.split_whitespace().nth(1) {
                let mut parts = ver.split('.');
                let major: u32 = parts.next().and_then(|p| p.parse().ok()).unwrap_or(0);
                let minor: u32 = parts.next().and_then(|p| p.parse().ok()).unwrap_or(0);
                if major == 3 && minor >= 9 {
                    return Ok(candidate.to_string());
                }
            }
        }
    }
    Err("python3 ≥ 3.9 not found. Install it with: brew install python".into())
}

/// Create (once) a venv with the `anki` package; returns its python binary.
fn ensure_venv(app: &AppHandle) -> Result<PathBuf, String> {
    let env_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("anki-env");
    let py = env_dir.join("bin/python");
    let ok = py.exists()
        && Command::new(&py)
            .args(["-c", "import anki"])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
    if ok {
        return Ok(py);
    }
    let sys_py = python3()?;
    progress(app, "Setting up the Anki converter (first run only)…");
    let st = Command::new(&sys_py)
        .args(["-m", "venv", &env_dir.to_string_lossy()])
        .status()
        .map_err(|e| format!("venv: {e}"))?;
    if !st.success() {
        return Err("failed to create python venv".into());
    }
    progress(app, "Installing the official anki library…");
    let out = Command::new(env_dir.join("bin/pip"))
        .args(["install", "--quiet", "anki"])
        .output()
        .map_err(|e| format!("pip: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "pip install anki failed: {}",
            String::from_utf8_lossy(&out.stderr)
        ));
    }
    Ok(py)
}

fn strip_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for c in input.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            c if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn short_title(html: &str, fallback: &str, n: usize) -> String {
    let t = strip_html(html);
    let title: String = t.chars().take(60).collect();
    let title = title.trim().to_string();
    if title.is_empty() {
        format!("{fallback} #{n}")
    } else {
        title
    }
}

/// Rewrite `data-media="orig"` references to the imported (renamed) files.
/// The Python sidecar HTML-escapes the filename inside `data-media="…"`, so we
/// match the escaped form (filenames with `&`, `<`, `>`, `"` would otherwise
/// never rewrite and the media would break).
fn rewrite_media_refs(html: &str, renames: &std::collections::HashMap<String, String>) -> String {
    let esc = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
    };
    let mut out = html.to_string();
    for (orig, new) in renames {
        out = out.replace(
            &format!("data-media=\"{}\"", esc(orig)),
            &format!("data-media=\"{new}\""),
        );
    }
    out
}

#[tauri::command]
pub fn import_anki_deck(app: AppHandle, db: State<Db>, apkg_path: String) -> Result<ImportSummary, String> {
    if !Path::new(&apkg_path).exists() {
        return Err("file not found".into());
    }
    let py = ensure_venv(&app)?;
    let script = app
        .path()
        .resolve("resources/anki_convert.py", tauri::path::BaseDirectory::Resource)
        .map_err(|e| format!("converter script missing: {e}"))?;

    let out_dir = std::env::temp_dir().join(format!("vocapp-import-{}", uuid::Uuid::new_v4().simple()));
    progress(&app, "Reading the deck with Anki's importer…");
    let out = Command::new(&py)
        .args([
            script.to_string_lossy().as_ref(),
            &apkg_path,
            out_dir.to_string_lossy().as_ref(),
        ])
        .output()
        .map_err(|e| format!("converter: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "converter failed: {}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        ));
    }

    let json = std::fs::read_to_string(out_dir.join("cards.json"))
        .map_err(|e| format!("no cards.json: {e}"))?;
    let deck: ConvertedDeck = serde_json::from_str(&json).map_err(|e| format!("bad cards.json: {e}"))?;

    // Copy media into the store under fresh unique names; remember the mapping.
    progress(&app, "Copying media…");
    let media_src = out_dir.join("media");
    let media_dst = media::media_dir(&app);
    std::fs::create_dir_all(&media_dst).map_err(|e| e.to_string())?;
    let mut renames = std::collections::HashMap::new();
    if let Ok(entries) = std::fs::read_dir(&media_src) {
        for entry in entries.flatten() {
            let orig = entry.file_name().to_string_lossy().to_string();
            let ext = Path::new(&orig)
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("bin")
                .to_lowercase();
            let new = format!("{}.{}", uuid::Uuid::new_v4().simple(), ext);
            if std::fs::copy(entry.path(), media_dst.join(&new)).is_ok() {
                renames.insert(orig, new);
            }
        }
    }

    // Drip-feed: batches of `import_new_per_day` become due one day apart.
    progress(&app, "Creating cards…");
    let conn = db.conn();
    let per_day: usize = db::new_per_day(&conn).max(1) as usize;

    let base_name = deck.deck_name.trim().to_string();
    let unique_deck_name = |conn: &rusqlite::Connection, wanted: &str| -> String {
        let mut name = wanted.to_string();
        let mut i = 2;
        while conn
            .query_row("SELECT COUNT(*) FROM glossaries WHERE name=?1", [&name], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap_or(0)
            > 0
        {
            name = format!("{wanted} ({i})");
            i += 1;
        }
        name
    };

    // One transaction for the whole import: an error part-way leaves the DB
    // untouched (no half-imported collections), and thousands of inserts commit
    // once instead of fsync-ing per row.
    conn.execute_batch("BEGIN")
        .map_err(|e| format!("could not begin import: {e}"))?;
    let mut deck_gids: Vec<i64> = Vec::new();

    let built: Result<ImportSummary, String> = (|| {
        let mut summary = ImportSummary {
            decks: vec![],
            collections: vec![],
            cards: 0,
            notes: 0,
            media: renames.len(),
        };

        // --- Cloze note types → one cloze deck (each {{cN::}} its own card) ---
        let cloze_notes: Vec<&ConvertedNote> = deck.notes.iter().filter(|n| n.kind == "cloze").collect();
        if !cloze_notes.is_empty() {
            let deck_name = unique_deck_name(&conn, &base_name);
            conn.execute(
                "INSERT INTO glossaries (name, source_lang, target_lang, kind) VALUES (?1, '', '', 'cloze')",
                rusqlite::params![deck_name],
            )
            .map_err(|e| e.to_string())?;
            let gid = conn.last_insert_rowid();

            for (i, note) in cloze_notes.iter().enumerate() {
                let due = chrono::Utc::now() + chrono::Duration::days((i / per_day) as i64);
                let text = rewrite_media_refs(&note.text, &renames);
                let base = short_title(&note.text, "Cloze", i + 1);
                let def = Some(strip_html(&note.text));
                // A cloze note with numbered blanks (c1, c2, …) becomes one card
                // per number; an unnumbered cloze yields a single card. Content
                // shape matches materialized cloze cards ({text, group, context}).
                for group in crate::collections::cloze_groups(&text) {
                    // Blank only this card's own group; sibling groups become plain text.
                    let card_text = match group {
                        Some(n) => crate::collections::isolate_cloze_group(&text, n),
                        None => text.clone(),
                    };
                    let content = serde_json::json!({ "text": card_text, "group": group, "context": "" }).to_string();
                    // Term must be unique enough for the duplicate guard; suffix on clash.
                    let mut final_term = base.clone();
                    let mut n = 2;
                    while conn
                        .query_row(
                            "SELECT COUNT(*) FROM cards WHERE glossary_id=?1 AND lower(term)=lower(?2)",
                            rusqlite::params![gid, final_term],
                            |r| r.get::<_, i64>(0),
                        )
                        .unwrap_or(0)
                        > 0
                    {
                        final_term = format!("{base} ({n})");
                        n += 1;
                    }
                    conn.execute(
                        "INSERT INTO cards (glossary_id, term, definition, due_at, content) VALUES (?1, ?2, ?3, ?4, ?5)",
                        rusqlite::params![
                            gid,
                            final_term,
                            def,
                            due.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                            content
                        ],
                    )
                    .map_err(|e| e.to_string())?;
                    summary.cards += 1;
                }
            }
            deck_gids.push(gid);
            summary.decks.push(deck_name);
        }

        // --- Every other note type → a Collection of Notes (one per note type) ---
        progress(&app, "Building collections…");
        let mut nt_order: Vec<String> = Vec::new();
        let mut nt_groups: std::collections::HashMap<String, Vec<&ConvertedNote>> = std::collections::HashMap::new();
        for note in deck.notes.iter().filter(|n| n.kind == "structured") {
            if !nt_groups.contains_key(&note.notetype) {
                nt_order.push(note.notetype.clone());
            }
            nt_groups.entry(note.notetype.clone()).or_default().push(note);
        }
        for nt in &nt_order {
            let group = &nt_groups[nt];
            let field_names = group[0].fields.clone();
            let ncols = field_names.len();
            let rows: Vec<Vec<String>> = group
                .iter()
                .map(|n| {
                    (0..ncols)
                        .map(|j| rewrite_media_refs(n.values.get(j).map(String::as_str).unwrap_or(""), &renames))
                        .collect()
                })
                .collect();
            let (cname, ncount) = crate::collections::import_collection(&conn, nt, &field_names, &rows)?;
            summary.collections.push(cname);
            summary.notes += ncount;
        }
        Ok(summary)
    })();

    let summary = match built {
        Ok(s) => {
            conn.execute_batch("COMMIT").map_err(|e| e.to_string())?;
            s
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            let _ = std::fs::remove_dir_all(&out_dir);
            return Err(e);
        }
    };
    // Shuffle the drip: reassign due dates in random order so day-batches aren't
    // fed in the deck's source order (an alphabetized deck would otherwise serve
    // all the A's on day one). See db::drip_card_ids.
    let per_day = db::new_per_day(&conn);
    for gid in &deck_gids {
        let ids: Vec<i64> = conn
            .prepare("SELECT id FROM cards WHERE glossary_id=?1")
            .and_then(|mut s| s.query_map([gid], |r| r.get(0)).and_then(|rows| rows.collect()))
            .unwrap_or_default();
        db::drip_card_ids(&conn, &ids, per_day);
    }
    // Mirror the created deck(s) to the public CSVs only after a successful commit.
    for gid in &deck_gids {
        db::mirror_public(&app, &conn, *gid);
    }

    let _ = std::fs::remove_dir_all(&out_dir);
    if summary.decks.is_empty() && summary.collections.is_empty() {
        return Err("the deck contained no importable notes".into());
    }
    Ok(summary)
}
