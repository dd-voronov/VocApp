//! Relocatable data root.
//!
//! All *live* user data lives under one root directory: the SQLite DB
//! (`vocapp.db`), the media store (`media/`), and the CSV deck mirror
//! (`Glossaries/`). By default the root is the OS app-data dir
//! (`~/Library/Application Support/<identifier>`); the user can point it
//! elsewhere — e.g. a synced cloud folder — via Settings → Data location.
//!
//! The chosen path is recorded in `location.json`, which ALWAYS stays at the
//! fixed OS app-data dir, never inside the relocatable root: it's the pointer
//! that tells us where the root is, so it cannot live there (chicken-and-egg).
//! The regenerable Anki venv (`anki-env/`) likewise stays at the fixed dir —
//! it is a cache, not data.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

const POINTER: &str = "location.json";

#[derive(Serialize, Deserialize, Default)]
struct Pointer {
    data_root: String,
}

/// Fixed OS app-data dir (`Application Support/<identifier>`). Holds the
/// pointer file and the Anki venv; never moves.
pub fn base_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .expect("app data dir unavailable")
}

fn pointer_path(app: &AppHandle) -> PathBuf {
    base_dir(app).join(POINTER)
}

/// The active data root: the pointer's target if set and non-empty, else the
/// base dir. A missing or malformed pointer silently falls back — the app must
/// always be able to open *some* database.
pub fn data_root(app: &AppHandle) -> PathBuf {
    if let Ok(txt) = std::fs::read_to_string(pointer_path(app)) {
        if let Ok(p) = serde_json::from_str::<Pointer>(&txt) {
            let root = p.data_root.trim();
            if !root.is_empty() {
                return PathBuf::from(root);
            }
        }
    }
    base_dir(app)
}

pub fn media_dir(app: &AppHandle) -> PathBuf {
    data_root(app).join("media")
}

pub fn mirror_dir(app: &AppHandle) -> PathBuf {
    data_root(app).join("Glossaries")
}

fn write_pointer(app: &AppHandle, root: &Path) -> Result<(), String> {
    let base = base_dir(app);
    std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    let ptr = Pointer {
        data_root: root.to_string_lossy().to_string(),
    };
    let txt = serde_json::to_string_pretty(&ptr).map_err(|e| e.to_string())?;
    std::fs::write(base.join(POINTER), txt).map_err(|e| e.to_string())
}

/// Grant the asset protocol read access to the media store at its *current*
/// (possibly relocated) location. The compiled scope only covers the default
/// `$APPDATA/media/**`; without this a relocated root would fail to load any
/// image or audio in the webview.
pub fn allow_media_scope(app: &AppHandle) {
    let _ = app
        .asset_protocol_scope()
        .allow_directory(media_dir(app), true);
}

#[derive(Serialize)]
pub struct DataLocation {
    path: String,
    is_default: bool,
    default_path: String,
}

#[tauri::command]
pub fn get_data_location(app: AppHandle) -> DataLocation {
    let root = data_root(&app);
    let base = base_dir(&app);
    DataLocation {
        is_default: root == base,
        path: root.to_string_lossy().to_string(),
        default_path: base.to_string_lossy().to_string(),
    }
}

#[tauri::command]
pub fn reveal_data_location(app: AppHandle) -> Result<(), String> {
    let root = data_root(&app);
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    tauri_plugin_opener::open_path(root.to_string_lossy().to_string(), None::<String>)
        .map_err(|e| e.to_string())
}

/// Relocate the data root: copy DB + media + Glossaries from the current root
/// into `dest`, then record `dest` as the new root. Copy — not move — so the
/// old location survives as a rollback until the user is satisfied. The caller
/// restarts (`relaunch`) so the new root is opened cleanly.
#[tauri::command]
pub fn set_data_location(
    app: AppHandle,
    db: tauri::State<crate::db::Db>,
    dest: String,
) -> Result<(), String> {
    let dest_raw = dest.trim();
    if dest_raw.is_empty() {
        return Err("empty path".into());
    }
    std::fs::create_dir_all(dest_raw).map_err(|e| e.to_string())?;
    let src = data_root(&app);
    let dest = PathBuf::from(dest_raw)
        .canonicalize()
        .unwrap_or_else(|_| PathBuf::from(dest_raw));
    let src = src.canonicalize().unwrap_or(src);
    if dest == src {
        return Ok(());
    }

    // Copy the DB while holding the connection lock so no write lands
    // mid-copy. Rollback-journal mode (the default) keeps `vocapp.db`
    // self-consistent between transactions, so a plain file copy is safe.
    {
        let _conn = db.conn();
        copy_file(&src.join("vocapp.db"), &dest.join("vocapp.db"))?;
        for sidecar in ["vocapp.db-wal", "vocapp.db-shm"] {
            let s = src.join(sidecar);
            if s.exists() {
                copy_file(&s, &dest.join(sidecar))?;
            }
        }
    }
    copy_dir(&src.join("media"), &dest.join("media"))?;
    copy_dir(&src.join("Glossaries"), &dest.join("Glossaries"))?;

    write_pointer(&app, &dest)
}

/// Restart the app so a newly-pointed data root is opened from a clean start.
#[tauri::command]
pub fn relaunch(app: AppHandle) {
    app.restart();
}

fn copy_file(src: &Path, dest: &Path) -> Result<(), String> {
    if !src.exists() {
        return Ok(());
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::copy(src, dest).map_err(|e| e.to_string())?;
    Ok(())
}

fn copy_dir(src: &Path, dest: &Path) -> Result<(), String> {
    if !src.exists() {
        return Ok(());
    }
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    for entry in std::fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        let from = entry.path();
        let to = dest.join(&name);
        if entry.file_type().map_err(|e| e.to_string())?.is_dir() {
            copy_dir(&from, &to)?;
        } else {
            std::fs::copy(&from, &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
