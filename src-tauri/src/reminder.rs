use chrono::Local;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

use crate::db::{self, Db};

/// Background loop: keeps the tray due-counter fresh and fires the single
/// daily reminder at the configured time. Runs every 30s off the main thread.
pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || loop {
        tick(&app);
        std::thread::sleep(std::time::Duration::from_secs(30));
    });
}

fn tick(app: &AppHandle) {
    let due = {
        let db = app.state::<Db>();
        let conn = db.conn();
        db::due_count(&conn)
    };

    // Tray title: macOS menu-bar "badge" is text next to the icon.
    if let Some(tray) = app.tray_by_id("main") {
        let title = if due > 0 { due.to_string() } else { String::new() };
        let _ = tray.set_title(Some(title));
    }

    // Daily reminder.
    let (reminder_time, last_notified) = {
        let db = app.state::<Db>();
        let conn = db.conn();
        (
            db::get_setting(&conn, "reminder_time").unwrap_or_else(|| "19:00".into()),
            db::get_setting(&conn, "last_notified_date").unwrap_or_default(),
        )
    };
    let now = Local::now();
    let today = now.format("%Y-%m-%d").to_string();
    let hhmm = now.format("%H:%M").to_string();

    if due > 0 && last_notified != today && hhmm >= reminder_time {
        let body = if last_notified.is_empty() {
            format!("{due} card{} due today", if due == 1 { "" } else { "s" })
        } else {
            format!(
                "{due} card{} waiting for review",
                if due == 1 { "" } else { "s" }
            )
        };
        let _ = app
            .notification()
            .builder()
            .title("VocApp — time to study")
            .body(&body)
            .show();
        let db = app.state::<Db>();
        let conn = db.conn();
        db::set_setting_internal(&conn, "last_notified_date", &today);
    }
}
