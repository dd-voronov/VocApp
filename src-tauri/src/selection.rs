/// Reading the current text selection from whatever app is frontmost.
///
/// Two-stage strategy:
/// 1. Accessibility API (via `get-selected-text`) — clean, instant, but many
///    apps (Chrome, VS Code, terminals) report an *empty* selection through AX
///    even when text is selected.
/// 2. Simulated ⌘C posted as a CGEvent, with clipboard save/restore. Requires
///    only the Accessibility permission (no AppleScript/Automation prompt).
///    We wait for the user to release the hotkey modifiers first — otherwise
///    the held ⌃⌘ merges into the synthetic keystroke and the copy fails.
use std::time::{Duration, Instant};

use core_graphics::event::{CGEvent, CGEventFlags, CGEventTapLocation};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventSourceKeyState(state_id: i32, keycode: u16) -> bool;
}

const COMBINED_SESSION_STATE: i32 = 0;
/// A capture is only seeded into the popup when it reads like a vocabulary term
/// or short phrase. Single-line text longer than this is dropped (the popup
/// opens empty instead) — a paragraph isn't a term, and a giant payload in the
/// lookup input can freeze the UI.
const MAX_CAPTURE_CHARS: usize = 80;
// Virtual keycodes for modifier keys (both sides where applicable).
const MODIFIER_KEYCODES: [u16; 8] = [0x37, 0x36, 0x3B, 0x3E, 0x3A, 0x3D, 0x38, 0x3C];
const KVK_ANSI_C: u16 = 8;

fn any_modifier_down() -> bool {
    MODIFIER_KEYCODES
        .iter()
        .any(|&k| unsafe { CGEventSourceKeyState(COMBINED_SESSION_STATE, k) })
}

fn wait_modifiers_released(max: Duration) {
    let start = Instant::now();
    while any_modifier_down() && start.elapsed() < max {
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn post_cmd_c() -> Result<(), String> {
    // Build from a *private* event source so macOS does not composite the
    // current hardware modifier state into the synthetic event. With the
    // combined-session source a stuck/held modifier (e.g. the ⌃ from the
    // ⌃⌘ hotkey) bleeds in and turns our ⌘C into a *different* chord in the
    // target app — a DevTools shortcut in Chrome, a non-copy in a terminal.
    let src = CGEventSource::new(CGEventSourceStateID::Private)
        .map_err(|_| "event source".to_string())?;
    let down = CGEvent::new_keyboard_event(src.clone(), KVK_ANSI_C, true)
        .map_err(|_| "key down event".to_string())?;
    down.set_flags(CGEventFlags::CGEventFlagCommand);
    down.post(CGEventTapLocation::HID);
    std::thread::sleep(Duration::from_millis(20));
    let up = CGEvent::new_keyboard_event(src, KVK_ANSI_C, false)
        .map_err(|_| "key up event".to_string())?;
    up.set_flags(CGEventFlags::CGEventFlagCommand);
    up.post(CGEventTapLocation::HID);
    Ok(())
}

/// Clipboard-based capture: save → simulated ⌘C → poll for a pasteboard
/// changeCount bump → restore. changeCount (not text comparison) is the
/// reliable "a copy happened" signal: with copy-on-selection terminals the
/// copied text can be identical to what the clipboard already held.
fn capture_via_clipboard() -> String {
    let Ok(mut cb) = arboard::Clipboard::new() else {
        return String::new();
    };
    let pasteboard = objc2_app_kit::NSPasteboard::generalPasteboard();
    let saved = cb.get_text().ok();
    let count_before = pasteboard.changeCount();

    // The user is likely still holding ⌃⌘ from the hotkey press.
    wait_modifiers_released(Duration::from_millis(700));
    // Still a modifier physically down? Do NOT fire the synthetic ⌘C — the
    // held key would merge into it and trigger the wrong chord in the target
    // app. Fall back to whatever is already on the clipboard instead.
    if any_modifier_down() {
        return saved.unwrap_or_default();
    }

    if post_cmd_c().is_err() {
        return saved.unwrap_or_default();
    }

    // Poll for the copy to land (apps write the pasteboard asynchronously).
    let start = Instant::now();
    let mut captured = String::new();
    let mut bumped = false;
    while start.elapsed() < Duration::from_millis(400) {
        std::thread::sleep(Duration::from_millis(40));
        if pasteboard.changeCount() != count_before {
            captured = cb.get_text().unwrap_or_default();
            bumped = true;
            break;
        }
    }

    // No changeCount bump: the app ignored the synthetic ⌘C, or it is a
    // copy-on-selection app (e.g. the VS Code terminal) that already put the
    // selection on the clipboard. Either way, use what's on the clipboard now
    // — for copy-on-selection apps that *is* the live selection. Nothing
    // changed, so no restore is needed.
    if !bumped {
        return saved.unwrap_or_default();
    }

    // Restore what the user had (text only; non-text clipboard is cleared).
    if captured != saved.clone().unwrap_or_default() {
        match saved {
            Some(s) => {
                let _ = cb.set_text(s);
            }
            None => {
                let _ = cb.clear();
            }
        }
    }
    captured
}

/// Whether the clipboard currently holds an image (rather than text) — used to
/// skip seeding the lookup input (pasting an image would freeze the app).
pub fn clipboard_has_image() -> bool {
    arboard::Clipboard::new()
        .and_then(|mut c| c.get_image().map(|_| ()))
        .is_ok()
}

/// Filter a raw capture down to something worth seeding into the lookup input.
/// Only a short, single-line term/phrase survives; a multi-line blob (paragraph
/// or code snippet), a link, or anything past the length cap is dropped so the
/// popup opens empty rather than pasting junk the user has to clear.
fn clean_capture(text: &str) -> String {
    let t = text.trim();
    if t.is_empty() {
        return String::new();
    }
    // Multi-line → a paragraph or code snippet, never a single term.
    if t.contains('\n') || t.contains('\r') {
        return String::new();
    }
    // Longer than a phrase.
    if t.chars().count() > MAX_CAPTURE_CHARS {
        return String::new();
    }
    // Links: an explicit scheme/www prefix, or a space-free token with a scheme.
    let lower = t.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("www.") {
        return String::new();
    }
    if t.contains("://") && !t.chars().any(char::is_whitespace) {
        return String::new();
    }
    t.to_string()
}

/// Menu-bar / tray open: no synthetic keystroke, no Accessibility, no focus
/// dance. Just surface whatever's on the clipboard as an editable suggestion.
pub fn read_clipboard_sync() -> String {
    let Ok(mut cb) = arboard::Clipboard::new() else {
        return String::new();
    };
    clean_capture(&cb.get_text().unwrap_or_default())
}

pub fn get_selection_sync() -> String {
    // Stage 1: Accessibility API. NOTE: Ok("") is a *common* answer from
    // Chrome/VS Code/terminals even with a real selection — treat it the
    // same as an error and fall through to the clipboard path.
    let ax_text = get_selected_text::get_selected_text().unwrap_or_default();
    let captured = if ax_text.trim().is_empty() {
        capture_via_clipboard()
    } else {
        ax_text
    };
    clean_capture(&captured)
}

#[tauri::command]
pub fn get_selection() -> String {
    get_selection_sync()
}

#[tauri::command]
pub fn check_accessibility() -> bool {
    macos_accessibility_client::accessibility::application_is_trusted()
}

/// Shows the system prompt that deep-links to the Accessibility pane.
#[tauri::command]
pub fn request_accessibility() -> bool {
    macos_accessibility_client::accessibility::application_is_trusted_with_prompt()
}
