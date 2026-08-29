mod anki_import;
mod collections;
mod csv_mirror;
mod db;
mod lookup;
mod media;
mod reminder;
mod selection;
mod srs;
mod storage;
mod tts;

use std::sync::Mutex;
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

pub struct Hotkeys(pub Mutex<(Shortcut, Shortcut, Shortcut)>); // (toggle, save, swap)

const DEFAULT_TOGGLE: &str = "ctrl+super+t";
const DEFAULT_SAVE: &str = "ctrl+super+s";
const DEFAULT_SWAP: &str = "ctrl+super+x";

/// Top-right corner, just below the menu bar — where system notifications
/// appear. Clamped so the window never hangs off the monitor edge. `w`/`h`
/// are the *intended* physical size — passed explicitly because
/// `outer_size()` can lag right after `set_size`.
fn place_popup(popup: &tauri::WebviewWindow, w: i32, h: i32) {
    let monitor = popup
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| popup.primary_monitor().ok().flatten());
    if let Some(m) = monitor {
        let scale = m.scale_factor();
        let msize = m.size();
        let mpos = m.position();
        let margin = (12.0 * scale) as i32;
        let x = (mpos.x + msize.width as i32 - w - margin).max(mpos.x);
        let y = (mpos.y + (44.0 * scale) as i32)
            .clamp(mpos.y, mpos.y + (msize.height as i32 - h).max(0));
        let _ = popup.set_position(PhysicalPosition::new(x, y));
    }
}

fn position_popup(popup: &tauri::WebviewWindow) {
    if let Ok(s) = popup.outer_size() {
        place_popup(popup, s.width as i32, s.height as i32);
    }
}

#[derive(Clone, serde::Serialize)]
struct PopupOpenPayload {
    ax: bool,
}

/// How the popup was opened — decides whether we read the live selection or
/// just the clipboard.
#[derive(Clone, Copy, PartialEq)]
enum OpenSource {
    /// Global hotkey: do the AX read + synthetic-⌘C selection capture.
    Hotkey,
    /// Tray click / "Translate…" menu: no synthetic events, just the clipboard.
    MenuBar,
}

fn open_popup(app: &AppHandle, source: OpenSource) {
    let Some(popup) = app.get_webview_window("popup") else { return };

    if source == OpenSource::MenuBar {
        // No Accessibility, no synthetic keystroke, no focus dance — read the
        // clipboard directly and take focus immediately. Report `ax: true`
        // because this path needs no permission, so the frontend must not warn.
        position_popup(&popup);
        let _ = popup.set_focusable(true);
        let _ = popup.show();
        let _ = popup.set_focus();
        let _ = popup.emit("popup-open", PopupOpenPayload { ax: true });
        // An image on the clipboard must never reach the lookup input
        // (pasting it freezes the app) — skip seeding entirely.
        if !selection::clipboard_has_image() {
            let sel = selection::read_clipboard_sync();
            let sel = sel.trim();
            if !sel.is_empty() {
                let _ = popup.emit("popup-selection", sel.to_string());
            }
        }
        return;
    }

    let ax = selection::check_accessibility();
    // Show the window instantly; the captured text arrives later via the
    // `popup-selection` event. While capture runs the popup must not be
    // focusable: the source app has to keep focus for the AX read / synthetic
    // ⌘C to target it (and so the frontend gets keyboard focus only when the
    // window can actually receive it).
    let _ = popup.set_focusable(false);
    position_popup(&popup);
    let _ = popup.show();
    let _ = popup.emit("popup-open", PopupOpenPayload { ax });
    let app = app.clone();
    std::thread::spawn(move || {
        let selection = if ax { selection::get_selection_sync() } else { String::new() };
        let _ = app.run_on_main_thread({
            let app = app.clone();
            move || {
                if let Some(popup) = app.get_webview_window("popup") {
                    let _ = popup.set_focusable(true);
                    let _ = popup.set_focus();
                    let sel = selection.trim();
                    if !sel.is_empty() {
                        let _ = popup.emit("popup-selection", sel.to_string());
                    }
                }
            }
        });
    });
}

/// Explicit dismiss (hotkey toggle, Esc, save): hide the popup and deactivate
/// the app so macOS returns focus to whatever the user was working in.
fn dismiss_popup(app: &AppHandle) {
    if let Some(popup) = app.get_webview_window("popup") {
        let _ = popup.hide();
    }
    #[cfg(target_os = "macos")]
    let _ = app.hide();
}

fn toggle_popup(app: &AppHandle, source: OpenSource) {
    if let Some(popup) = app.get_webview_window("popup") {
        if popup.is_visible().unwrap_or(false) {
            dismiss_popup(app);
        } else {
            open_popup(app, source);
        }
    }
}

fn show_main_window(app: &AppHandle, tab: &str) {
    if let Some(win) = app.get_webview_window("main") {
        // While the main window is open the app behaves like a regular one
        // (dock icon, Cmd+Tab); closing it returns to menu-bar-only mode.
        #[cfg(target_os = "macos")]
        let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
        let _ = win.show();
        let _ = win.set_focus();
        let _ = win.emit("navigate", tab);
    }
}

fn register_hotkeys(app: &AppHandle, toggle: &str, save: &str, swap: &str) -> Result<(), String> {
    let toggle_sc: Shortcut = toggle
        .parse()
        .map_err(|e| format!("bad toggle hotkey \"{toggle}\": {e:?}"))?;
    let save_sc: Shortcut = save
        .parse()
        .map_err(|e| format!("bad save hotkey \"{save}\": {e:?}"))?;
    let swap_sc: Shortcut = swap
        .parse()
        .map_err(|e| format!("bad swap hotkey \"{swap}\": {e:?}"))?;
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    gs.register(toggle_sc).map_err(|e| format!("register toggle: {e}"))?;
    gs.register(save_sc).map_err(|e| format!("register save: {e}"))?;
    gs.register(swap_sc).map_err(|e| format!("register swap: {e}"))?;
    *app.state::<Hotkeys>().0.lock().unwrap() = (toggle_sc, save_sc, swap_sc);
    Ok(())
}

#[tauri::command]
fn update_hotkeys(
    app: AppHandle,
    db: tauri::State<db::Db>,
    toggle: String,
    save: String,
    swap: String,
) -> Result<(), String> {
    register_hotkeys(&app, &toggle, &save, &swap)?;
    let conn = db.conn();
    db::set_setting_internal(&conn, "hotkey_toggle", &toggle);
    db::set_setting_internal(&conn, "hotkey_save", &save);
    db::set_setting_internal(&conn, "hotkey_swap", &swap);
    Ok(())
}

#[tauri::command]
fn hide_popup(app: AppHandle) {
    dismiss_popup(&app);
}

/// Resize the popup to explicit logical dimensions. Callers pick the size for
/// the active view: the lookup widens for side-by-side definition + translation
/// (480 ↔ 900), the manual card-type tabs use a taller form.
#[tauri::command]
fn resize_popup(app: AppHandle, width: f64, height: f64) {
    if let Some(popup) = app.get_webview_window("popup") {
        let _ = popup.set_size(tauri::LogicalSize::new(width, height));
        let scale = popup.scale_factor().unwrap_or(1.0);
        place_popup(&popup, (width * scale) as i32, (height * scale) as i32);
    }
}

#[tauri::command]
fn open_main(app: AppHandle, tab: String) {
    // Navigating from the popup: hide only the popup (not `app.hide()` —
    // that would take down the main window we are about to show).
    if let Some(popup) = app.get_webview_window("popup") {
        let _ = popup.hide();
    }
    show_main_window(&app, &tab);
}

#[tauri::command]
fn get_autostart(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    let al = app.autolaunch();
    if enabled {
        al.enable().map_err(|e| e.to_string())
    } else {
        al.disable().map_err(|e| e.to_string())
    }
}

#[tauri::command]
fn open_mirror_folder(app: AppHandle) -> Result<(), String> {
    let dir = db::mirror_dir(&app);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    tauri_plugin_opener::open_path(dir.to_string_lossy().to_string(), None::<String>)
        .map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--autostart"]),
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let (toggle, save, swap) = *app.state::<Hotkeys>().0.lock().unwrap();
                    if *shortcut == toggle {
                        toggle_popup(app, OpenSource::Hotkey);
                    } else if *shortcut == save || *shortcut == swap {
                        if let Some(popup) = app.get_webview_window("popup") {
                            if popup.is_visible().unwrap_or(false) {
                                let event = if *shortcut == save { "popup-save" } else { "popup-swap" };
                                let _ = popup.emit(event, ());
                            }
                        }
                    }
                })
                .build(),
        )
        .setup(|app| {
            // Launched at login → stay in the menu bar. Launched manually →
            // show the main window like a regular app (dock icon, Cmd+Tab).
            let autostarted = std::env::args().any(|a| a == "--autostart");
            #[cfg(target_os = "macos")]
            app.set_activation_policy(if autostarted {
                tauri::ActivationPolicy::Accessory
            } else {
                tauri::ActivationPolicy::Regular
            });
            if autostarted {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
            }

            // Database. Grant the asset protocol access to the media store at
            // its configured location (the compiled scope only covers the
            // default $APPDATA/media, so a relocated root would fail to load
            // images/audio without this).
            storage::allow_media_scope(app.handle());
            let conn = db::init(app.handle()).expect("failed to open database");
            app.manage(db::Db(Mutex::new(conn)));
            app.manage(tts::Speaker(Mutex::new(None)));
            app.manage(Hotkeys(Mutex::new((
                DEFAULT_TOGGLE.parse().unwrap(),
                DEFAULT_SAVE.parse().unwrap(),
                DEFAULT_SWAP.parse().unwrap(),
            ))));

            // Hotkeys from settings (fall back to defaults on bad values).
            let (toggle, save, swap) = {
                let db = app.state::<db::Db>();
                let conn = db.conn();
                (
                    db::get_setting(&conn, "hotkey_toggle").unwrap_or_else(|| DEFAULT_TOGGLE.into()),
                    db::get_setting(&conn, "hotkey_save").unwrap_or_else(|| DEFAULT_SAVE.into()),
                    db::get_setting(&conn, "hotkey_swap").unwrap_or_else(|| DEFAULT_SWAP.into()),
                )
            };
            if register_hotkeys(app.handle(), &toggle, &save, &swap).is_err() {
                let _ = register_hotkeys(app.handle(), DEFAULT_TOGGLE, DEFAULT_SAVE, DEFAULT_SWAP);
            }

            // Tray.
            let open_item = MenuItemBuilder::with_id("open", "Open VocApp").build(app)?;
            let translate_item =
                MenuItemBuilder::with_id("translate", "Translate…").build(app)?;
            let study_item = MenuItemBuilder::with_id("study", "Start study session").build(app)?;
            let quit_item = MenuItemBuilder::with_id("quit", "Quit VocApp").build(app)?;
            let menu = MenuBuilder::new(app)
                .items(&[&open_item, &translate_item, &study_item])
                .separator()
                .items(&[&quit_item])
                .build()?;
            let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))
                .expect("tray icon");
            TrayIconBuilder::with_id("main")
                .icon(tray_icon)
                .icon_as_template(true)
                .menu(&menu)
                // Left click → capture popup directly; the menu stays on right click.
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_popup(tray.app_handle(), OpenSource::MenuBar);
                    }
                })
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => show_main_window(app, "glossaries"),
                    "translate" => open_popup(app, OpenSource::MenuBar),
                    "study" => show_main_window(app, "study"),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;

            // Daily reminder + tray counter loop.
            reminder::spawn(app.handle().clone());

            Ok(())
        })
        .on_window_event(|window, event| {
            match event {
                // Closing the main window hides it — the app lives in the tray.
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if window.label() == "main" {
                        api.prevent_close();
                        let _ = window.hide();
                        #[cfg(target_os = "macos")]
                        let _ = window
                            .app_handle()
                            .set_activation_policy(tauri::ActivationPolicy::Accessory);
                    }
                }
                // The popup no longer auto-hides on focus loss — it stays put
                // (always-on-top) until explicitly closed via the toggle/save
                // hotkeys or its Save / ✕ buttons.
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            // glossaries & cards
            db::list_glossaries,
            db::create_glossary,
            db::rename_glossary,
            db::delete_glossary,
            db::list_cards,
            db::create_card,
            db::update_card,
            db::delete_card,
            db::reset_cards,
            db::reset_deck,
            db::set_deck_paused,
            db::delete_cards,
            db::move_card,
            db::move_cards,
            db::copy_cards,
            // study
            db::get_due_cards,
            db::get_practice_cards,
            db::grade_card,
            db::start_session,
            db::finish_session,
            db::get_due_count,
            db::get_stats,
            // settings
            db::get_settings,
            db::set_setting,
            // lookup & speech
            lookup::lookup,
            lookup::enrich_ipa,
            lookup::enrich_extras,
            tts::speak,
            tts::list_voices,
            // media & import
            media::get_media_dir,
            media::save_media,
            media::save_media_from_path,
            anki_import::import_anki_deck,
            // collections / notes
            collections::import_collection_folder,
            collections::export_quizpack,
            collections::list_collections,
            collections::get_collection,
            collections::create_collection,
            collections::update_collection_meta,
            collections::delete_collection,
            collections::duplicate_collection,
            collections::add_attribute,
            collections::rename_attribute,
            collections::reorder_attributes,
            collections::set_key_attribute,
            collections::change_attribute_type,
            collections::delete_attribute,
            collections::list_notes,
            collections::get_note,
            collections::create_note,
            collections::update_note,
            collections::delete_note,
            collections::make_deck_from_collection,
            collections::update_deck_recipe,
            collections::sync_deck,
            collections::detach_deck,
            collections::get_deck_link,
            collections::list_collection_decks,
            // selection & permissions
            selection::get_selection,
            selection::check_accessibility,
            selection::request_accessibility,
            // app control
            update_hotkeys,
            hide_popup,
            resize_popup,
            open_main,
            get_autostart,
            set_autostart,
            open_mirror_folder,
            storage::get_data_location,
            storage::set_data_location,
            storage::reveal_data_location,
            storage::relaunch,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
