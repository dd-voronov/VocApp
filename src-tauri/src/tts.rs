use std::process::{Child, Command};
use std::sync::Mutex;

/// Pronunciation via macOS system voices (`say`) — free, offline, per-language.
/// speechSynthesis is unavailable in WKWebView, so this lives on the Rust side.

pub struct Speaker(pub Mutex<Option<Child>>);

const DEFAULT_VOICES: &[(&str, &str)] = &[
    ("en", "Samantha"),
    ("ru", "Milena"),
    ("es", "Mónica"),
];

fn pick_voice(lang: &str) -> Option<String> {
    let short = lang.split(['-', '_']).next().unwrap_or(lang).to_lowercase();
    // Preferred voice first…
    if let Some((_, v)) = DEFAULT_VOICES.iter().find(|(l, _)| *l == short) {
        if voice_exists(v) {
            return Some(v.to_string());
        }
    }
    // …else the first installed voice for the language.
    let out = Command::new("say").arg("-v").arg("?").output().ok()?;
    let listing = String::from_utf8_lossy(&out.stdout);
    for line in listing.lines() {
        // Format: "Name (Variant)   ll_CC    # sample"
        if let Some(idx) = line.find(char::is_whitespace) {
            let rest = &line[idx..];
            if rest.trim_start().to_lowercase().starts_with(&format!("{short}_")) {
                return Some(line[..idx].to_string());
            }
        }
        // Voice names may contain spaces; match on the locale column instead.
        if line.to_lowercase().contains(&format!(" {short}_")) {
            if let Some(pos) = line.to_lowercase().find(&format!(" {short}_")) {
                return Some(line[..pos].trim().to_string());
            }
        }
    }
    None
}

fn voice_exists(voice: &str) -> bool {
    Command::new("say")
        .arg("-v")
        .arg("?")
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).lines().any(|l| l.starts_with(voice)))
        .unwrap_or(false)
}

/// Default speaking rate in words per minute. macOS's own default (~175 for
/// English) is too fast for language learning; ~20% slower reads clearly.
const DEFAULT_RATE: &str = "145";

#[tauri::command]
pub fn speak(
    state: tauri::State<Speaker>,
    db: tauri::State<crate::db::Db>,
    text: String,
    lang: String,
) -> Result<(), String> {
    let text = text.trim().to_string();
    if text.is_empty() {
        return Ok(());
    }
    let rate = {
        let conn = db.conn();
        crate::db::get_setting(&conn, "tts_rate").unwrap_or_else(|| DEFAULT_RATE.into())
    };
    // Stop any ongoing speech so rapid clicks don't overlap.
    if let Some(mut child) = state.0.lock().unwrap().take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    let mut cmd = Command::new("say");
    if let Some(voice) = pick_voice(&lang) {
        cmd.arg("-v").arg(voice);
    }
    cmd.arg("-r").arg(&rate);
    // "--" guards against terms starting with a dash.
    let child = cmd.arg("--").arg(&text).spawn().map_err(|e| e.to_string())?;
    *state.0.lock().unwrap() = Some(child);
    Ok(())
}

#[tauri::command]
pub fn list_voices() -> Vec<String> {
    Command::new("say")
        .arg("-v")
        .arg("?")
        .output()
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .map(|l| l.to_string())
                .collect()
        })
        .unwrap_or_default()
}
