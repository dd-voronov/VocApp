/// Media storage for rich cards: images and audio recordings live as plain
/// files in `$APP_DATA/media/`, referenced from card HTML by filename
/// (`data-media="<name>"`). The webview loads them through the Tauri asset
/// protocol (`convertFileSrc`).
use std::path::PathBuf;

use base64::Engine;
use tauri::AppHandle;

pub fn media_dir(app: &AppHandle) -> PathBuf {
    crate::storage::media_dir(app)
}

#[tauri::command]
pub fn get_media_dir(app: AppHandle) -> Result<String, String> {
    let dir = media_dir(&app);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.to_string_lossy().to_string())
}

/// Store a media blob (base64, no data-URL prefix) and return the generated
/// filename. `ext` like "png", "jpg", "m4a", "webm".
#[tauri::command]
pub fn save_media(app: AppHandle, data_b64: String, ext: String) -> Result<String, String> {
    let ext: String = ext
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect::<String>()
        .to_lowercase();
    if ext.is_empty() {
        return Err("missing file extension".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_b64.as_bytes())
        .map_err(|e| format!("bad base64: {e}"))?;
    if bytes.is_empty() {
        return Err("empty media payload".into());
    }
    let dir = media_dir(&app);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let name = format!("{}.{}", uuid::Uuid::new_v4().simple(), ext);
    std::fs::write(dir.join(&name), bytes).map_err(|e| e.to_string())?;
    Ok(name)
}

/// Copy a file picked in Finder into the media store; returns the new name.
#[tauri::command]
pub fn save_media_from_path(app: AppHandle, path: String) -> Result<String, String> {
    let src = PathBuf::from(&path);
    let ext = src
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("bin")
        .to_lowercase();
    let dir = media_dir(&app);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let name = format!("{}.{}", uuid::Uuid::new_v4().simple(), ext);
    std::fs::copy(&src, dir.join(&name)).map_err(|e| e.to_string())?;
    Ok(name)
}
