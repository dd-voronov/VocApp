//! Collections / Notes layer.
//!
//! A **Collection** owns an attribute schema and a set of **Notes** (one object
//! per concept). A **Deck** ("make a deck from a collection") is *derived*: its
//! cards are **materialized** from Note values through a **recipe**
//! `{front, back, context}` into the existing `cards` columns, so every existing
//! renderer / SRS path works unchanged. A derived deck stays **linked** to its
//! collection (live view) until detached; detaching clears each card's `note_id`
//! so the deck becomes a normal standalone deck.
//!
//! This is additive and parallel to the linguistic (translation/explanation)
//! decks, which are untouched.

use chrono::Utc;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use tauri::{AppHandle, State};

use crate::db::{mirror_public, Db};

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn is_media(atype: &str) -> bool {
    atype == "image" || atype == "audio"
}

// ---------- models ----------

#[derive(Serialize, Deserialize, Clone)]
pub struct Collection {
    pub id: i64,
    pub name: String,
    pub cover_media: Option<String>,
    pub created_at: String,
    pub note_count: i64,
    pub attr_count: i64,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Attribute {
    pub id: i64,
    pub collection_id: i64,
    pub name: String,
    pub atype: String,
    pub is_key: bool,
    pub sort_order: i64,
}

#[derive(Serialize)]
pub struct CollectionDetail {
    pub collection: Collection,
    pub attributes: Vec<Attribute>,
}

#[derive(Deserialize)]
pub struct NewAttribute {
    pub name: String,
    pub atype: String,
    #[serde(default)]
    pub is_key: bool,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct NoteValue {
    pub attribute_id: i64,
    pub value: String,
}

/// A row in the note list: identity + how "full" the note is, no content.
#[derive(Serialize)]
pub struct NoteRow {
    pub id: i64,
    pub title: String,
    pub thumb: Option<String>, // media filename of the key/first image, if any
    pub filled: i64,
    pub total: i64,
    pub created_at: String,
}

#[derive(Serialize)]
pub struct NoteDetail {
    pub id: i64,
    pub collection_id: i64,
    pub created_at: String,
    pub values: Vec<NoteValue>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Recipe {
    #[serde(default)]
    pub front: Vec<i64>,
    #[serde(default)]
    pub back: Vec<i64>,
    #[serde(default)]
    pub context: Vec<i64>,
}

#[derive(Serialize)]
pub struct DeckLink {
    pub collection_id: i64,
    pub collection_name: String,
    pub recipe: Recipe,
}

#[derive(Serialize)]
pub struct CollectionDeck {
    pub id: i64,
    pub name: String,
    pub kind: String,
    pub card_count: i64,
}

// ---------- internal load helpers (owned data, no live statements) ----------

fn load_attributes(conn: &Connection, collection_id: i64) -> Vec<Attribute> {
    conn.prepare(
        "SELECT id, collection_id, name, atype, is_key, sort_order FROM attributes \
         WHERE collection_id=?1 ORDER BY sort_order, id",
    )
    .and_then(|mut s| {
        s.query_map(params![collection_id], |r| {
            Ok(Attribute {
                id: r.get(0)?,
                collection_id: r.get(1)?,
                name: r.get(2)?,
                atype: r.get(3)?,
                is_key: r.get::<_, i64>(4)? != 0,
                sort_order: r.get(5)?,
            })
        })
        .and_then(|rows| rows.collect())
    })
    .unwrap_or_default()
}

fn load_note_values(conn: &Connection, note_id: i64) -> HashMap<i64, String> {
    let mut map = HashMap::new();
    if let Ok(mut s) = conn.prepare("SELECT attribute_id, value FROM note_values WHERE note_id=?1") {
        if let Ok(rows) = s.query_map(params![note_id], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        }) {
            for row in rows.flatten() {
                map.insert(row.0, row.1);
            }
        }
    }
    map
}

/// Decks linked to a collection that have a materialization recipe.
fn linked_decks(conn: &Connection, collection_id: i64) -> Vec<(i64, String, Recipe)> {
    conn.prepare(
        "SELECT id, kind, recipe FROM glossaries WHERE collection_id=?1 AND recipe IS NOT NULL",
    )
    .and_then(|mut s| {
        s.query_map(params![collection_id], |r| {
            let recipe_json: String = r.get(2)?;
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                serde_json::from_str(&recipe_json).unwrap_or_default(),
            ))
        })
        .and_then(|rows| rows.collect())
    })
    .unwrap_or_default()
}

// ---------- materialization ----------

/// A media value is `filename` optionally suffixed with `?w=<px>` (display
/// width in pixels, for images). Split it into (filename, width).
fn parse_media(value: &str) -> (&str, Option<i64>) {
    match value.find("?w=") {
        Some(i) => (&value[..i], value[i + 3..].trim().parse::<i64>().ok()),
        None => (value, None),
    }
}

/// Escape text destined for an HTML text node.
fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}
/// Escape a value destined for a double-quoted HTML attribute.
fn attr_escape(s: &str) -> String {
    html_escape(s).replace('"', "&quot;")
}

fn render_value(atype: &str, value: &str) -> String {
    let v = value.trim();
    if v.is_empty() {
        return String::new();
    }
    match atype {
        "image" => {
            let (name, w) = parse_media(v);
            let name = attr_escape(name);
            match w {
                Some(px) => format!("<img data-media=\"{name}\" style=\"width:{px}px;max-width:100%\">"),
                None => format!("<img data-media=\"{name}\" style=\"max-width:100%\">"),
            }
        }
        "audio" => format!("<audio data-media=\"{}\" controls preload=\"metadata\"></audio>", attr_escape(v)),
        "link" => {
            // Only http(s)/mailto become real links; anything else (e.g.
            // javascript:) renders as inert text so it can't inject into the webview.
            let safe = v.starts_with("http://") || v.starts_with("https://") || v.starts_with("mailto:");
            if safe {
                format!("<a href=\"{}\">{}</a>", attr_escape(v), html_escape(v))
            } else {
                html_escape(v)
            }
        }
        // Plain text/number must never be interpreted as markup.
        "text" | "number" => html_escape(value),
        // longtext is rich HTML authored in our editor — kept as-is.
        _ => value.to_string(),
    }
}

/// Concatenate a side's attributes (stacked, in recipe order), skipping empties.
fn render_side(
    attr_ids: &[i64],
    vals: &HashMap<i64, String>,
    types: &HashMap<i64, String>,
) -> String {
    attr_ids
        .iter()
        .filter_map(|id| {
            let raw = vals.get(id).map(String::as_str).unwrap_or("");
            let t = types.get(id).map(String::as_str).unwrap_or("text");
            let html = render_value(t, raw);
            if html.is_empty() {
                None
            } else {
                Some(html)
            }
        })
        .collect::<Vec<_>>()
        .join("<br>")
}

/// Context is stacked with a label per field (supporting detail, shown on reveal).
fn render_context(
    attr_ids: &[i64],
    vals: &HashMap<i64, String>,
    types: &HashMap<i64, String>,
    names: &HashMap<i64, String>,
) -> String {
    attr_ids
        .iter()
        .filter_map(|id| {
            let raw = vals.get(id).map(String::as_str).unwrap_or("");
            let t = types.get(id).map(String::as_str).unwrap_or("text");
            let html = render_value(t, raw);
            if html.is_empty() {
                return None;
            }
            let label = names.get(id).map(String::as_str).unwrap_or("");
            Some(format!(
                "<div class=\"ctx-field\"><span class=\"ctx-label\">{label}</span>{html}</div>"
            ))
        })
        .collect::<Vec<_>>()
        .join("")
}

/// Distinct cloze groups present in a front HTML fragment (`data-c="N"`).
/// If cloze spans exist without a group number, returns `[None]` (one card, all
/// blanks reveal together — today's single-group behaviour). Always ≥ 1 entry.
pub fn cloze_groups(html: &str) -> Vec<Option<i64>> {
    let mut groups: Vec<i64> = Vec::new();
    let marker = "data-c=\"";
    let mut rest = html;
    while let Some(pos) = rest.find(marker) {
        rest = &rest[pos + marker.len()..];
        let num: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(n) = num.parse::<i64>() {
            if !groups.contains(&n) {
                groups.push(n);
            }
        }
    }
    if groups.is_empty() {
        vec![None]
    } else {
        groups.sort_unstable();
        groups.into_iter().map(Some).collect()
    }
}

/// For a multi-cloze card targeting one group: demote every OTHER group's
/// spoiler span to plain markup — drop `cloze` from its class and remove
/// `data-c` — so the stored card text blanks only its own group. Spans without
/// a group number are left alone (legacy single-group behaviour).
pub fn isolate_cloze_group(html: &str, group: i64) -> String {
    let mut out = String::with_capacity(html.len());
    let mut rest = html;
    while let Some(start) = rest.find("<span") {
        let (before, tag_on) = rest.split_at(start);
        out.push_str(before);
        let Some(end) = tag_on.find('>') else {
            out.push_str(tag_on);
            return out;
        };
        let tag = &tag_on[..=end];
        let n = tag.find("data-c=\"").and_then(|i| {
            tag[i + 8..].split('"').next().and_then(|s| s.parse::<i64>().ok())
        });
        match n {
            Some(m) if m != group => out.push_str(&demote_cloze_span(tag)),
            _ => out.push_str(tag),
        }
        rest = &tag_on[end + 1..];
    }
    out.push_str(rest);
    out
}

/// Rewrite one `<span …>` open tag: strip the `data-c` attribute and the
/// `cloze` class token (dropping `class` entirely if nothing else remains).
fn demote_cloze_span(tag: &str) -> String {
    let mut t = tag.to_string();
    if let Some(i) = t.find("data-c=\"") {
        if let Some(len) = t[i + 8..].find('"') {
            let mut from = i;
            // Also eat the single space that separated the attribute.
            if from > 0 && t.as_bytes()[from - 1] == b' ' {
                from -= 1;
            }
            t.replace_range(from..i + 8 + len + 1, "");
        }
    }
    if let Some(i) = t.find("class=\"") {
        if let Some(len) = t[i + 7..].find('"') {
            let classes = t[i + 7..i + 7 + len].to_string();
            let kept: Vec<&str> = classes.split_whitespace().filter(|c| *c != "cloze").collect();
            if kept.is_empty() {
                let mut from = i;
                if from > 0 && t.as_bytes()[from - 1] == b' ' {
                    from -= 1;
                }
                t.replace_range(from..i + 7 + len + 1, "");
            } else {
                t.replace_range(i + 7..i + 7 + len, &kept.join(" "));
            }
        }
    }
    t
}

struct BuiltCard {
    term: String,
    content: String,
    group: Option<i64>,
}

#[cfg(test)]
mod cloze_tests {
    use super::*;

    #[test]
    fn isolate_keeps_target_and_demotes_others() {
        let html = r#"a <span class="cloze" data-c="1">x</span> b <span class="cloze" data-c="2">y</span> c"#;
        assert_eq!(
            isolate_cloze_group(html, 1),
            r#"a <span class="cloze" data-c="1">x</span> b <span>y</span> c"#
        );
        assert_eq!(
            isolate_cloze_group(html, 2),
            r#"a <span>x</span> b <span class="cloze" data-c="2">y</span> c"#
        );
    }

    #[test]
    fn isolate_leaves_ungrouped_spans_and_other_tags_alone() {
        let html = r#"<span class="cloze">plain</span> <sup>t</sup> <span style="color:red" class="hl cloze" data-c="3">z</span>"#;
        assert_eq!(
            isolate_cloze_group(html, 1),
            r#"<span class="cloze">plain</span> <sup>t</sup> <span style="color:red" class="hl">z</span>"#
        );
    }
}

/// Materialize a note into one or more cards (per kind + recipe).
fn build_cards(
    kind: &str,
    recipe: &Recipe,
    vals: &HashMap<i64, String>,
    attrs: &[Attribute],
) -> Vec<BuiltCard> {
    let types: HashMap<i64, String> = attrs.iter().map(|a| (a.id, a.atype.clone())).collect();
    let names: HashMap<i64, String> = attrs.iter().map(|a| (a.id, a.name.clone())).collect();

    let key_id = attrs.iter().find(|a| a.is_key).map(|a| a.id);
    let term = key_id
        .and_then(|id| vals.get(&id))
        .map(|v| strip_html(v))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Note".to_string());

    let front = render_side(&recipe.front, vals, &types);
    let context = render_context(&recipe.context, vals, &types, &names);

    if kind == "cloze" {
        cloze_groups(&front)
            .into_iter()
            .map(|group| {
                // Each card blanks only its own group; the other groups are
                // baked in as plain text so the card is self-contained.
                let text = match group {
                    Some(n) => isolate_cloze_group(&front, n),
                    None => front.clone(),
                };
                let content = serde_json::json!({
                    "text": text,
                    "group": group,
                    "context": context,
                })
                .to_string();
                BuiltCard {
                    term: term.clone(),
                    content,
                    group,
                }
            })
            .collect()
    } else {
        let back = render_side(&recipe.back, vals, &types);
        let content = serde_json::json!({
            "front": front,
            "back": back,
            "context": context,
        })
        .to_string();
        vec![BuiltCard {
            term,
            content,
            group: None,
        }]
    }
}

/// Naive HTML-to-text for the card title.
fn strip_html(html: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.replace("&nbsp;", " ").trim().to_string()
}

// ---------- structured import (e.g. Anki note types) → a Collection ----------

/// Extract the `data-media="…"` filename from a media element.
fn extract_data_media(s: &str) -> Option<String> {
    let m = "data-media=\"";
    let i = s.find(m)?;
    let rest = &s[i + m.len()..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

/// `Some(name)` iff the value is exactly a single `<img data-media="name">`.
fn only_image(v: &str) -> Option<String> {
    let t = v.trim();
    let name = extract_data_media(t)?;
    (t == format!("<img data-media=\"{name}\">")).then_some(name)
}

/// `Some(name)` iff the value is exactly a single `<audio data-media="name"></audio>`.
fn only_audio(v: &str) -> Option<String> {
    let t = v.trim();
    let name = extract_data_media(t)?;
    (t == format!("<audio data-media=\"{name}\"></audio>")).then_some(name)
}

fn looks_number(s: &str) -> bool {
    // A plain decimal only — reject f64 quirks like "inf", "nan", "1e9", "0x…".
    let t = s.trim();
    let body = t.strip_prefix('-').unwrap_or(t);
    let (mut seen_digit, mut seen_dot) = (false, false);
    for c in body.chars() {
        match c {
            '0'..='9' => seen_digit = true,
            '.' if !seen_dot => seen_dot = true,
            _ => return false,
        }
    }
    seen_digit
}

fn looks_url(s: &str) -> bool {
    let t = s.trim();
    (t.starts_with("http://") || t.starts_with("https://")) && !t.contains(char::is_whitespace)
}

/// Infer a collection attribute type from every value seen in that column.
/// Only non-empty values vote; an all-empty column defaults to Text.
fn infer_atype(values: &[&str]) -> String {
    let present: Vec<&str> = values.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
    if present.is_empty() {
        return "text".into();
    }
    if present.iter().all(|v| only_image(v).is_some()) {
        return "image".into();
    }
    if present.iter().all(|v| only_audio(v).is_some()) {
        return "audio".into();
    }
    if present.iter().all(|v| looks_number(&strip_html(v))) {
        return "number".into();
    }
    if present.iter().all(|v| looks_url(&strip_html(v))) {
        return "link".into();
    }
    // Rich or long content → Long text; short plain content → Text.
    let longish = present
        .iter()
        .any(|v| v.contains('<') || strip_html(v).chars().count() > 80);
    if longish { "longtext".into() } else { "text".into() }
}

/// The value actually stored on a note for a given attribute type: media fields
/// keep only the bare filename (as MediaPicker/render_value expect); number/link
/// keep the plain text; text/longtext keep their (rewritten) content.
fn transform_value(atype: &str, raw: &str) -> String {
    match atype {
        "image" => only_image(raw).unwrap_or_default(),
        "audio" => only_audio(raw).unwrap_or_default(),
        "number" | "link" => strip_html(raw).trim().to_string(),
        _ => raw.to_string(),
    }
}

/// Note ids of a collection, oldest first (materialization order).
fn collection_note_ids(conn: &Connection, collection_id: i64) -> Vec<i64> {
    conn.prepare("SELECT id FROM notes WHERE collection_id=?1 ORDER BY id")
        .and_then(|mut s| s.query_map(params![collection_id], |r| r.get(0)).and_then(|rows| rows.collect()))
        .unwrap_or_default()
}

fn unique_collection_name(conn: &Connection, wanted: &str) -> String {
    let mut name = wanted.to_string();
    let mut i = 2;
    while conn
        .query_row("SELECT COUNT(*) FROM collections WHERE name=?1", params![name], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap_or(0)
        > 0
    {
        name = format!("{wanted} ({i})");
        i += 1;
    }
    name
}

/// Build a Collection from raw imported notes. `field_names` are the ordered
/// attribute names; `rows` holds one entry per note, each aligned to
/// `field_names` with the (media-rewritten) value for every field. Attribute
/// types are inferred per column; the headline/key is the first non-media field.
/// Returns `(collection name used, notes inserted)`.
pub fn import_collection(
    conn: &Connection,
    notetype_name: &str,
    field_names: &[String],
    rows: &[Vec<String>],
) -> Result<(String, usize), String> {
    if field_names.is_empty() {
        return Err("note type has no fields".into());
    }
    let ncols = field_names.len();

    let atypes: Vec<String> = (0..ncols)
        .map(|j| {
            let col: Vec<&str> = rows.iter().map(|r| r.get(j).map(String::as_str).unwrap_or("")).collect();
            infer_atype(&col)
        })
        .collect();

    // Headline = first non-media field (a media file makes a poor title), else first.
    let key_idx = (0..ncols)
        .find(|&j| atypes[j] != "image" && atypes[j] != "audio")
        .unwrap_or(0);

    let base = notetype_name.trim();
    let name = unique_collection_name(conn, if base.is_empty() { "Imported" } else { base });
    conn.execute("INSERT INTO collections (name) VALUES (?1)", params![name])
        .map_err(|e| e.to_string())?;
    let cid = conn.last_insert_rowid();

    let mut attr_ids: Vec<i64> = Vec::with_capacity(ncols);
    for j in 0..ncols {
        let attr_name = field_names[j].trim();
        let attr_name = if attr_name.is_empty() { format!("Field {}", j + 1) } else { attr_name.to_string() };
        conn.execute(
            "INSERT INTO attributes (collection_id, name, atype, is_key, sort_order) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![cid, attr_name, atypes[j], (j == key_idx) as i64, j as i64],
        )
        .map_err(|e| e.to_string())?;
        attr_ids.push(conn.last_insert_rowid());
    }

    let mut count = 0usize;
    for row in rows {
        conn.execute("INSERT INTO notes (collection_id) VALUES (?1)", params![cid])
            .map_err(|e| e.to_string())?;
        let nid = conn.last_insert_rowid();
        let vals: Vec<NoteValue> = (0..ncols)
            .filter_map(|j| {
                let raw = row.get(j).map(String::as_str).unwrap_or("");
                let stored = transform_value(&atypes[j], raw);
                (!stored.trim().is_empty()).then(|| NoteValue { attribute_id: attr_ids[j], value: stored })
            })
            .collect();
        write_note_values(conn, nid, &vals);
        count += 1;
    }
    Ok((name, count))
}

fn insert_built_card(conn: &Connection, glossary_id: i64, note_id: i64, b: &BuiltCard, due_at: &str) {
    let _ = conn.execute(
        "INSERT INTO cards (glossary_id, term, translations, synonyms, examples, due_at, content, note_id) \
         VALUES (?1, ?2, '[]', '[]', '[]', ?3, ?4, ?5)",
        params![glossary_id, b.term, due_at, b.content, note_id],
    );
}

/// The user's "new cards per day" drip rate (shared with Anki import + reset).
fn import_per_day(conn: &Connection) -> usize {
    crate::db::new_per_day(conn).max(1) as usize
}

fn content_group(content: &str) -> Option<i64> {
    serde_json::from_str::<serde_json::Value>(content)
        .ok()
        .and_then(|v| v.get("group").and_then(|g| g.as_i64()))
}

/// Whether the graded content (front/back for frontback, text for cloze)
/// differs between an old card's content JSON and a freshly built one.
fn graded_changed(kind: &str, old: &str, new: &str) -> bool {
    let ov: serde_json::Value = serde_json::from_str(old).unwrap_or_default();
    let nv: serde_json::Value = serde_json::from_str(new).unwrap_or_default();
    let field = |v: &serde_json::Value, k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
    if kind == "cloze" {
        field(&ov, "text") != field(&nv, "text")
    } else {
        field(&ov, "front") != field(&nv, "front") || field(&ov, "back") != field(&nv, "back")
    }
}

fn update_card_content(conn: &Connection, card_id: i64, term: &str, content: &str, reset: bool) {
    if reset {
        // Back to brand-new SRS state (front/back changed → re-learn).
        let _ = conn.execute(
            "UPDATE cards SET term=?1, content=?2, ease=2.5, interval_days=0, status='new', \
             due_at=?3, last_reviewed_at=NULL, correct_count=0, wrong_count=0, learned_at=NULL WHERE id=?4",
            params![term, content, now_iso(), card_id],
        );
    } else {
        let _ = conn.execute(
            "UPDATE cards SET term=?1, content=?2 WHERE id=?3",
            params![term, content, card_id],
        );
    }
}

/// Reconcile one deck's cards for one note against a freshly built set,
/// preserving SRS where the graded content is unchanged.
fn reconcile_deck_note(
    conn: &Connection,
    glossary_id: i64,
    note_id: i64,
    kind: &str,
    built: &[BuiltCard],
) {
    let existing: Vec<(i64, String)> = conn
        .prepare("SELECT id, content FROM cards WHERE glossary_id=?1 AND note_id=?2")
        .and_then(|mut s| {
            s.query_map(params![glossary_id, note_id], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })
            .and_then(|rows| rows.collect())
        })
        .unwrap_or_default();

    if kind == "cloze" {
        // Match by cloze group (unique per note within a deck): update matches,
        // insert new groups, drop groups that no longer exist.
        for b in built {
            match existing.iter().find(|(_, c)| content_group(c) == b.group) {
                Some((id, c)) => {
                    let reset = graded_changed(kind, c, &b.content);
                    update_card_content(conn, *id, &b.term, &b.content, reset);
                }
                None => insert_built_card(conn, glossary_id, note_id, b, &now_iso()),
            }
        }
        for (id, c) in &existing {
            let g = content_group(c);
            if !built.iter().any(|b| b.group == g) {
                let _ = conn.execute("DELETE FROM cards WHERE id=?1", params![id]);
            }
        }
    } else {
        // Front-Back: exactly one card per note.
        match (existing.first(), built.first()) {
            (Some((id, c)), Some(b)) => {
                let reset = graded_changed(kind, c, &b.content);
                update_card_content(conn, *id, &b.term, &b.content, reset);
            }
            (None, Some(b)) => insert_built_card(conn, glossary_id, note_id, b, &now_iso()),
            _ => {}
        }
        // Drop any extras (shouldn't happen for frontback).
        for (id, _) in existing.iter().skip(1) {
            let _ = conn.execute("DELETE FROM cards WHERE id=?1", params![id]);
        }
    }
}

/// Re-materialize a note across every linked deck (used on create + update).
fn rematerialize_note(app: &AppHandle, conn: &Connection, note_id: i64) {
    let collection_id: i64 = match conn.query_row(
        "SELECT collection_id FROM notes WHERE id=?1",
        params![note_id],
        |r| r.get(0),
    ) {
        Ok(v) => v,
        Err(_) => return,
    };
    let attrs = load_attributes(conn, collection_id);
    let vals = load_note_values(conn, note_id);
    for (gid, kind, recipe) in linked_decks(conn, collection_id) {
        let built = build_cards(&kind, &recipe, &vals, &attrs);
        reconcile_deck_note(conn, gid, note_id, &kind, &built);
        mirror_public(app, conn, gid);
    }
}

/// Detach a deck from its collection: clear the link + recipe, and clear each
/// card's `note_id` so the deck becomes a normal standalone deck.
fn detach_deck_internal(conn: &Connection, glossary_id: i64) {
    let _ = conn.execute(
        "UPDATE cards SET note_id=NULL WHERE glossary_id=?1",
        params![glossary_id],
    );
    let _ = conn.execute(
        "UPDATE glossaries SET collection_id=NULL, recipe=NULL WHERE id=?1",
        params![glossary_id],
    );
}

// ---------- collection commands ----------

#[tauri::command]
pub fn list_collections(db: State<Db>) -> Result<Vec<Collection>, String> {
    let conn = db.conn();
    let mut stmt = conn
        .prepare(
            "SELECT c.id, c.name, c.cover_media, c.created_at, \
             (SELECT COUNT(*) FROM notes n WHERE n.collection_id=c.id) AS nc, \
             (SELECT COUNT(*) FROM attributes a WHERE a.collection_id=c.id) AS ac \
             FROM collections c ORDER BY c.name",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(Collection {
                id: r.get(0)?,
                name: r.get(1)?,
                cover_media: r.get(2)?,
                created_at: r.get(3)?,
                note_count: r.get(4)?,
                attr_count: r.get(5)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_collection(db: State<Db>, id: i64) -> Result<CollectionDetail, String> {
    let conn = db.conn();
    let collection = conn
        .query_row(
            "SELECT c.id, c.name, c.cover_media, c.created_at, \
             (SELECT COUNT(*) FROM notes n WHERE n.collection_id=c.id), \
             (SELECT COUNT(*) FROM attributes a WHERE a.collection_id=c.id) \
             FROM collections c WHERE c.id=?1",
            params![id],
            |r| {
                Ok(Collection {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    cover_media: r.get(2)?,
                    created_at: r.get(3)?,
                    note_count: r.get(4)?,
                    attr_count: r.get(5)?,
                })
            },
        )
        .map_err(|e| e.to_string())?;
    let attributes = load_attributes(&conn, id);
    Ok(CollectionDetail { collection, attributes })
}

fn validate_schema(attrs: &[NewAttribute]) -> Result<(), String> {
    if attrs.len() < 2 {
        return Err("A collection needs at least 2 attributes".into());
    }
    let keys = attrs.iter().filter(|a| a.is_key).count();
    if keys != 1 {
        return Err("Exactly one attribute must be the key/title".into());
    }
    Ok(())
}

#[tauri::command]
pub fn create_collection(
    db: State<Db>,
    name: String,
    cover_media: Option<String>,
    attributes: Vec<NewAttribute>,
) -> Result<i64, String> {
    validate_schema(&attributes)?;
    let conn = db.conn();
    conn.execute(
        "INSERT INTO collections (name, cover_media) VALUES (?1, ?2)",
        params![name.trim(), cover_media],
    )
    .map_err(|e| e.to_string())?;
    let id = conn.last_insert_rowid();
    for (i, a) in attributes.iter().enumerate() {
        conn.execute(
            "INSERT INTO attributes (collection_id, name, atype, is_key, sort_order) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, a.name.trim(), a.atype, a.is_key as i64, i as i64],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(id)
}

#[tauri::command]
pub fn update_collection_meta(
    db: State<Db>,
    id: i64,
    name: String,
    cover_media: Option<String>,
) -> Result<(), String> {
    let conn = db.conn();
    conn.execute(
        "UPDATE collections SET name=?1, cover_media=?2 WHERE id=?3",
        params![name.trim(), cover_media, id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn delete_collection(app: AppHandle, db: State<Db>, id: i64) -> Result<(), String> {
    let conn = db.conn();
    // Auto-detach every linked deck so it survives as a standalone deck.
    let deck_ids: Vec<i64> = conn
        .prepare("SELECT id FROM glossaries WHERE collection_id=?1")
        .and_then(|mut s| {
            s.query_map(params![id], |r| r.get(0)).and_then(|rows| rows.collect())
        })
        .unwrap_or_default();
    for gid in &deck_ids {
        detach_deck_internal(&conn, *gid);
        mirror_public(&app, &conn, *gid);
    }
    conn.execute("DELETE FROM collections WHERE id=?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn duplicate_collection(db: State<Db>, id: i64) -> Result<i64, String> {
    let conn = db.conn();
    let (name, cover): (String, Option<String>) = conn
        .query_row(
            "SELECT name, cover_media FROM collections WHERE id=?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    // Unique-name the copy.
    let mut new_name = format!("{name} copy");
    let mut n = 2;
    while conn
        .query_row("SELECT 1 FROM collections WHERE name=?1", params![new_name], |_| Ok(()))
        .is_ok()
    {
        new_name = format!("{name} copy {n}");
        n += 1;
    }
    conn.execute(
        "INSERT INTO collections (name, cover_media) VALUES (?1, ?2)",
        params![new_name, cover],
    )
    .map_err(|e| e.to_string())?;
    let new_id = conn.last_insert_rowid();

    // Copy attributes, keeping an old->new id map.
    let attrs = load_attributes(&conn, id);
    let mut attr_map: HashMap<i64, i64> = HashMap::new();
    for a in &attrs {
        conn.execute(
            "INSERT INTO attributes (collection_id, name, atype, is_key, sort_order) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![new_id, a.name, a.atype, a.is_key as i64, a.sort_order],
        )
        .map_err(|e| e.to_string())?;
        attr_map.insert(a.id, conn.last_insert_rowid());
    }

    // Copy notes + values (media filenames are shared in the store, no file copy).
    let note_ids: Vec<i64> = conn
        .prepare("SELECT id FROM notes WHERE collection_id=?1 ORDER BY id")
        .and_then(|mut s| s.query_map(params![id], |r| r.get(0)).and_then(|rows| rows.collect()))
        .unwrap_or_default();
    for old_note in note_ids {
        conn.execute("INSERT INTO notes (collection_id) VALUES (?1)", params![new_id])
            .map_err(|e| e.to_string())?;
        let new_note = conn.last_insert_rowid();
        let vals = load_note_values(&conn, old_note);
        for (old_attr, value) in vals {
            if let Some(new_attr) = attr_map.get(&old_attr) {
                conn.execute(
                    "INSERT INTO note_values (note_id, attribute_id, value) VALUES (?1, ?2, ?3)",
                    params![new_note, new_attr, value],
                )
                .map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(new_id)
}

// ---------- attribute commands ----------

#[tauri::command]
pub fn add_attribute(
    db: State<Db>,
    collection_id: i64,
    name: String,
    atype: String,
) -> Result<i64, String> {
    let conn = db.conn();
    let next: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(sort_order)+1, 0) FROM attributes WHERE collection_id=?1",
            params![collection_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    conn.execute(
        "INSERT INTO attributes (collection_id, name, atype, is_key, sort_order) VALUES (?1, ?2, ?3, 0, ?4)",
        params![collection_id, name.trim(), atype, next],
    )
    .map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

#[tauri::command]
pub fn rename_attribute(app: AppHandle, db: State<Db>, id: i64, name: String) -> Result<(), String> {
    let conn = db.0.lock().unwrap_or_else(|e| e.into_inner());
    let collection_id: i64 = conn
        .query_row("SELECT collection_id FROM attributes WHERE id=?1", params![id], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    conn.execute("UPDATE attributes SET name=?1 WHERE id=?2", params![name.trim(), id])
        .map_err(|e| e.to_string())?;
    // Context cards bake the attribute name in as a label → re-materialize.
    for nid in collection_note_ids(&conn, collection_id) {
        rematerialize_note(&app, &conn, nid);
    }
    Ok(())
}

#[tauri::command]
pub fn reorder_attributes(db: State<Db>, ordered_ids: Vec<i64>) -> Result<(), String> {
    let conn = db.conn();
    for (i, id) in ordered_ids.iter().enumerate() {
        conn.execute("UPDATE attributes SET sort_order=?1 WHERE id=?2", params![i as i64, id])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn set_key_attribute(db: State<Db>, collection_id: i64, attribute_id: i64) -> Result<(), String> {
    let conn = db.0.lock().unwrap_or_else(|e| e.into_inner());
    // The attribute must belong to the collection, else we'd clear the key
    // without setting a new one (leaving the collection key-less).
    let belongs: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM attributes WHERE id=?1 AND collection_id=?2",
            params![attribute_id, collection_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if belongs == 0 {
        return Err("attribute does not belong to this collection".into());
    }
    // One atomic statement → never a window with zero (or two) keys.
    conn.execute(
        "UPDATE attributes SET is_key = (id = ?1) WHERE collection_id = ?2",
        params![attribute_id, collection_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Change an attribute's type. Crossing the media boundary (into/out of
/// Image/Audio) drops that attribute's stored values — the frontend does the
/// double-confirm before calling this.
#[tauri::command]
pub fn change_attribute_type(app: AppHandle, db: State<Db>, id: i64, atype: String) -> Result<(), String> {
    let conn = db.0.lock().unwrap_or_else(|e| e.into_inner());
    let (collection_id, old): (i64, String) = conn
        .query_row(
            "SELECT collection_id, atype FROM attributes WHERE id=?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    if old != atype && (is_media(&old) || is_media(&atype)) {
        conn.execute("DELETE FROM note_values WHERE attribute_id=?1", params![id])
            .map_err(|e| e.to_string())?;
    }
    conn.execute("UPDATE attributes SET atype=?1 WHERE id=?2", params![atype, id])
        .map_err(|e| e.to_string())?;
    // Linked decks render each value through its attribute type — re-materialize
    // so their cards reflect the new type (and any dropped media values) at once.
    for nid in collection_note_ids(&conn, collection_id) {
        rematerialize_note(&app, &conn, nid);
    }
    Ok(())
}

/// Delete an attribute. Any deck whose recipe uses it is auto-detached first
/// (the sync link would otherwise break); the frontend double-confirms.
#[tauri::command]
pub fn delete_attribute(app: AppHandle, db: State<Db>, id: i64) -> Result<(), String> {
    let conn = db.conn();
    let collection_id: i64 = conn
        .query_row("SELECT collection_id FROM attributes WHERE id=?1", params![id], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    for (gid, _kind, recipe) in linked_decks(&conn, collection_id) {
        let used = recipe.front.contains(&id) || recipe.back.contains(&id) || recipe.context.contains(&id);
        if used {
            detach_deck_internal(&conn, gid);
            mirror_public(&app, &conn, gid);
        }
    }
    conn.execute("DELETE FROM attributes WHERE id=?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------- note commands ----------

#[tauri::command]
pub fn list_notes(db: State<Db>, collection_id: i64) -> Result<Vec<NoteRow>, String> {
    let conn = db.conn();
    let attrs = load_attributes(&conn, collection_id);
    let total = attrs.len() as i64;
    let key_id = attrs.iter().find(|a| a.is_key).map(|a| a.id);
    let first_image = attrs.iter().find(|a| a.atype == "image").map(|a| a.id);

    let note_ids: Vec<(i64, String)> = conn
        .prepare("SELECT id, created_at FROM notes WHERE collection_id=?1 ORDER BY id DESC")
        .and_then(|mut s| {
            s.query_map(params![collection_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
                .and_then(|rows| rows.collect())
        })
        .unwrap_or_default();

    let mut out = Vec::with_capacity(note_ids.len());
    for (nid, created_at) in note_ids {
        let vals = load_note_values(&conn, nid);
        let filled = vals.values().filter(|v| !v.trim().is_empty()).count() as i64;
        let title = key_id
            .and_then(|id| vals.get(&id))
            .map(|v| strip_html(v))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("Note #{nid}"));
        let thumb = first_image
            .and_then(|id| vals.get(&id))
            .filter(|v| !v.trim().is_empty())
            .map(|v| parse_media(v).0.to_string());
        out.push(NoteRow { id: nid, title, thumb, filled, total, created_at });
    }
    Ok(out)
}

#[tauri::command]
pub fn get_note(db: State<Db>, id: i64) -> Result<NoteDetail, String> {
    let conn = db.conn();
    let (collection_id, created_at): (i64, String) = conn
        .query_row("SELECT collection_id, created_at FROM notes WHERE id=?1", params![id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .map_err(|e| e.to_string())?;
    let values = load_note_values(&conn, id)
        .into_iter()
        .map(|(attribute_id, value)| NoteValue { attribute_id, value })
        .collect();
    Ok(NoteDetail { id, collection_id, created_at, values })
}

fn write_note_values(conn: &Connection, note_id: i64, values: &[NoteValue]) {
    let _ = conn.execute("DELETE FROM note_values WHERE note_id=?1", params![note_id]);
    for v in values {
        if v.value.trim().is_empty() {
            continue;
        }
        let _ = conn.execute(
            "INSERT INTO note_values (note_id, attribute_id, value) VALUES (?1, ?2, ?3)",
            params![note_id, v.attribute_id, v.value],
        );
    }
}

#[tauri::command]
pub fn create_note(
    app: AppHandle,
    db: State<Db>,
    collection_id: i64,
    values: Vec<NoteValue>,
) -> Result<i64, String> {
    let conn = db.conn();
    conn.execute("INSERT INTO notes (collection_id) VALUES (?1)", params![collection_id])
        .map_err(|e| e.to_string())?;
    let id = conn.last_insert_rowid();
    write_note_values(&conn, id, &values);
    // Live view: push a card into every linked deck.
    rematerialize_note(&app, &conn, id);
    Ok(id)
}

#[tauri::command]
pub fn update_note(app: AppHandle, db: State<Db>, id: i64, values: Vec<NoteValue>) -> Result<(), String> {
    let conn = db.conn();
    write_note_values(&conn, id, &values);
    // Propagate to linked decks; SRS resets only where front/back changed.
    rematerialize_note(&app, &conn, id);
    Ok(())
}

#[tauri::command]
pub fn delete_note(app: AppHandle, db: State<Db>, id: i64) -> Result<(), String> {
    let conn = db.conn();
    let gids: Vec<i64> = conn
        .prepare("SELECT DISTINCT glossary_id FROM cards WHERE note_id=?1")
        .and_then(|mut s| s.query_map(params![id], |r| r.get(0)).and_then(|rows| rows.collect()))
        .unwrap_or_default();
    conn.execute("DELETE FROM cards WHERE note_id=?1", params![id])
        .map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM notes WHERE id=?1", params![id])
        .map_err(|e| e.to_string())?;
    for gid in gids {
        mirror_public(&app, &conn, gid);
    }
    Ok(())
}

// ---------- deck (make-a-deck-from-collection) commands ----------

#[tauri::command]
pub fn make_deck_from_collection(
    app: AppHandle,
    db: State<Db>,
    collection_id: i64,
    name: String,
    kind: String,
    recipe: Recipe,
) -> Result<i64, String> {
    if kind != "frontback" && kind != "cloze" {
        return Err("A collection deck must be Front-Back or Cloze".into());
    }
    if recipe.front.is_empty() {
        return Err("Pick at least one Front attribute".into());
    }
    if kind == "frontback" && recipe.back.is_empty() {
        return Err("Front-Back decks need at least one Back attribute".into());
    }
    let conn = db.conn();
    let recipe_json = serde_json::to_string(&recipe).unwrap();
    conn.execute(
        "INSERT INTO glossaries (name, source_lang, target_lang, kind, collection_id, recipe) \
         VALUES (?1, 'en', 'en', ?2, ?3, ?4)",
        params![name.trim(), kind, collection_id, recipe_json],
    )
    .map_err(|e| e.to_string())?;
    let gid = conn.last_insert_rowid();

    let attrs = load_attributes(&conn, collection_id);
    let note_ids: Vec<i64> = conn
        .prepare("SELECT id FROM notes WHERE collection_id=?1 ORDER BY id")
        .and_then(|mut s| s.query_map(params![collection_id], |r| r.get(0)).and_then(|rows| rows.collect()))
        .unwrap_or_default();
    // Insert in the collection's own order (keeps the card list stable), then
    // drip a shuffled schedule so day-batches aren't fed source-first.
    let per_day = import_per_day(&conn) as i64;
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    for nid in note_ids.into_iter() {
        let vals = load_note_values(&conn, nid);
        for b in build_cards(&kind, &recipe, &vals, &attrs) {
            insert_built_card(&conn, gid, nid, &b, &now);
        }
    }
    let ids: Vec<i64> = conn
        .prepare("SELECT id FROM cards WHERE glossary_id=?1")
        .and_then(|mut s| s.query_map([gid], |r| r.get(0)).and_then(|rows| rows.collect()))
        .unwrap_or_default();
    crate::db::drip_card_ids(&conn, &ids, per_day);
    mirror_public(&app, &conn, gid);
    Ok(gid)
}

/// Change a linked deck's recipe (which attributes map to front/back/context)
/// and/or its kind, then re-materialize every card (SRS preserved where the
/// graded front/back is unchanged).
#[tauri::command]
pub fn update_deck_recipe(
    app: AppHandle,
    db: State<Db>,
    deck_id: i64,
    kind: String,
    recipe: Recipe,
) -> Result<(), String> {
    if kind != "frontback" && kind != "cloze" {
        return Err("A collection deck must be Front-Back or Cloze".into());
    }
    if recipe.front.is_empty() {
        return Err("Pick at least one Front attribute".into());
    }
    if kind == "frontback" && recipe.back.is_empty() {
        return Err("Front-Back decks need at least one Back attribute".into());
    }
    let conn = db.conn();
    let collection_id: i64 = conn
        .query_row("SELECT collection_id FROM glossaries WHERE id=?1", params![deck_id], |r| r.get(0))
        .map_err(|_| "Deck is not linked to a collection".to_string())?;
    let recipe_json = serde_json::to_string(&recipe).unwrap();
    conn.execute(
        "UPDATE glossaries SET kind=?1, recipe=?2 WHERE id=?3",
        params![kind, recipe_json, deck_id],
    )
    .map_err(|e| e.to_string())?;

    let attrs = load_attributes(&conn, collection_id);
    let note_ids: Vec<i64> = conn
        .prepare("SELECT id FROM notes WHERE collection_id=?1 ORDER BY id")
        .and_then(|mut s| s.query_map(params![collection_id], |r| r.get(0)).and_then(|rows| rows.collect()))
        .unwrap_or_default();
    for nid in note_ids {
        let vals = load_note_values(&conn, nid);
        let built = build_cards(&kind, &recipe, &vals, &attrs);
        reconcile_deck_note(&conn, deck_id, nid, &kind, &built);
    }
    mirror_public(&app, &conn, deck_id);
    Ok(())
}

/// Pull any Notes that don't yet have a card in this linked deck (manual catch-up).
#[tauri::command]
pub fn sync_deck(app: AppHandle, db: State<Db>, deck_id: i64) -> Result<i64, String> {
    let conn = db.conn();
    let (collection_id, kind, recipe_json): (Option<i64>, String, Option<String>) = conn
        .query_row(
            "SELECT collection_id, kind, recipe FROM glossaries WHERE id=?1",
            params![deck_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|e| e.to_string())?;
    let collection_id = collection_id.ok_or("Deck is not linked to a collection")?;
    let recipe: Recipe = recipe_json
        .and_then(|j| serde_json::from_str(&j).ok())
        .ok_or("Deck has no recipe")?;
    let attrs = load_attributes(&conn, collection_id);
    let note_ids: Vec<i64> = conn
        .prepare("SELECT id FROM notes WHERE collection_id=?1 ORDER BY id")
        .and_then(|mut s| s.query_map(params![collection_id], |r| r.get(0)).and_then(|rows| rows.collect()))
        .unwrap_or_default();
    let mut added = 0i64;
    // Catch-up can pull a large backlog at once — drip it like a fresh import,
    // shuffled, touching only the newly-added cards (existing ones keep theirs).
    let per_day = import_per_day(&conn) as i64;
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let mut new_ids: Vec<i64> = Vec::new();
    for nid in note_ids {
        let has: bool = conn
            .query_row(
                "SELECT 1 FROM cards WHERE glossary_id=?1 AND note_id=?2 LIMIT 1",
                params![deck_id, nid],
                |_| Ok(()),
            )
            .is_ok();
        if has {
            continue;
        }
        let vals = load_note_values(&conn, nid);
        for b in build_cards(&kind, &recipe, &vals, &attrs) {
            insert_built_card(&conn, deck_id, nid, &b, &now);
            new_ids.push(conn.last_insert_rowid());
            added += 1;
        }
    }
    crate::db::drip_card_ids(&conn, &new_ids, per_day);
    mirror_public(&app, &conn, deck_id);
    Ok(added)
}

#[tauri::command]
pub fn detach_deck(app: AppHandle, db: State<Db>, deck_id: i64) -> Result<(), String> {
    let conn = db.conn();
    detach_deck_internal(&conn, deck_id);
    mirror_public(&app, &conn, deck_id);
    Ok(())
}

/// Decks currently linked to a collection (for the collection view).
#[tauri::command]
pub fn list_collection_decks(db: State<Db>, collection_id: i64) -> Result<Vec<CollectionDeck>, String> {
    let conn = db.conn();
    let mut stmt = conn
        .prepare(
            "SELECT id, name, kind, (SELECT COUNT(*) FROM cards WHERE glossary_id=g.id) \
             FROM glossaries g WHERE collection_id=?1 ORDER BY name",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![collection_id], |r| {
            Ok(CollectionDeck {
                id: r.get(0)?,
                name: r.get(1)?,
                kind: r.get(2)?,
                card_count: r.get(3)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_deck_link(db: State<Db>, deck_id: i64) -> Result<Option<DeckLink>, String> {
    let conn = db.conn();
    let row: Option<(Option<i64>, Option<String>)> = conn
        .query_row(
            "SELECT collection_id, recipe FROM glossaries WHERE id=?1",
            params![deck_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok();
    let Some((Some(cid), Some(recipe_json))) = row else {
        return Ok(None);
    };
    let collection_name: String = conn
        .query_row("SELECT name FROM collections WHERE id=?1", params![cid], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let recipe: Recipe = serde_json::from_str(&recipe_json).unwrap_or_default();
    Ok(Some(DeckLink { collection_id: cid, collection_name, recipe }))
}

// ---------- portable-folder import (collection.json + notes.csv + assets/) ----------
//
// The folder contract shared with the `create-quiz-collection` skill and (later)
// QuizApp packages: `collection.json` declares name/cover/ordered attributes,
// `notes.csv` has one row per note with columns named after attributes, media
// columns hold paths relative to the folder (e.g. `assets/dolphin.jpg`).

#[derive(Deserialize)]
struct FolderAttr {
    name: String,
    #[serde(rename = "type")]
    atype: String,
    #[serde(default)]
    key: bool,
}

#[derive(Deserialize)]
struct FolderManifest {
    name: String,
    #[serde(default)]
    cover: Option<String>,
    attributes: Vec<FolderAttr>,
}

#[derive(Serialize)]
pub struct FolderImportSummary {
    pub name: String,
    pub notes: usize,
    pub media: usize,
}

fn normalize_atype(raw: &str) -> String {
    match raw.trim().to_lowercase().replace('_', "").as_str() {
        "longtext" => "longtext".into(),
        "image" => "image".into(),
        "audio" => "audio".into(),
        "number" => "number".into(),
        "link" => "link".into(),
        _ => "text".into(),
    }
}

#[tauri::command]
pub fn import_collection_folder(
    app: AppHandle,
    db: State<Db>,
    path: String,
) -> Result<FolderImportSummary, String> {
    let root = std::path::PathBuf::from(&path);
    let manifest_raw = std::fs::read_to_string(root.join("collection.json"))
        .map_err(|e| format!("no collection.json in the folder: {e}"))?;
    let manifest: FolderManifest =
        serde_json::from_str(&manifest_raw).map_err(|e| format!("bad collection.json: {e}"))?;
    if manifest.attributes.len() < 2 {
        return Err("collection.json must declare at least 2 attributes".into());
    }

    let mut rdr = csv::ReaderBuilder::new()
        .flexible(true)
        .from_path(root.join("notes.csv"))
        .map_err(|e| format!("no notes.csv in the folder: {e}"))?;
    let headers: Vec<String> = rdr
        .headers()
        .map_err(|e| format!("bad notes.csv: {e}"))?
        .iter()
        .map(|h| h.trim().trim_start_matches('\u{feff}').to_string())
        .collect();
    let rows: Vec<Vec<String>> = rdr
        .records()
        .filter_map(|r| r.ok())
        .map(|r| r.iter().map(|v| v.to_string()).collect())
        .collect();

    // Copy referenced media into the store under fresh names (same pattern as
    // Anki import); values then hold the bare filename, as render/picker expect.
    let media_dst = crate::media::media_dir(&app);
    std::fs::create_dir_all(&media_dst).map_err(|e| e.to_string())?;
    let mut renames: HashMap<String, String> = HashMap::new();
    let mut media_count = 0usize;
    let mut import_media = |rel: &str| -> String {
        let rel = rel.trim();
        if rel.is_empty() {
            return String::new();
        }
        if let Some(new) = renames.get(rel) {
            return new.clone();
        }
        let src = root.join(rel);
        let ext = src
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("bin")
            .to_lowercase();
        let new = format!("{}.{}", uuid::Uuid::new_v4().simple(), ext);
        if std::fs::copy(&src, media_dst.join(&new)).is_ok() {
            renames.insert(rel.to_string(), new.clone());
            media_count += 1;
            new
        } else {
            String::new()
        }
    };

    let conn = db.conn();
    let name = unique_collection_name(&conn, manifest.name.trim());
    let cover = manifest
        .cover
        .as_deref()
        .map(&mut import_media)
        .filter(|s| !s.is_empty());
    conn.execute(
        "INSERT INTO collections (name, cover_media) VALUES (?1, ?2)",
        params![name, cover],
    )
    .map_err(|e| e.to_string())?;
    let cid = conn.last_insert_rowid();

    // Exactly one key: honor the manifest, else fall back to the first attribute.
    let key_idx = manifest
        .attributes
        .iter()
        .position(|a| a.key)
        .unwrap_or(0);

    let mut attr_ids: Vec<(i64, String, Option<usize>)> = Vec::new(); // (id, atype, csv column)
    for (j, a) in manifest.attributes.iter().enumerate() {
        let atype = normalize_atype(&a.atype);
        conn.execute(
            "INSERT INTO attributes (collection_id, name, atype, is_key, sort_order) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![cid, a.name.trim(), atype, (j == key_idx) as i64, j as i64],
        )
        .map_err(|e| e.to_string())?;
        let col = headers.iter().position(|h| h == a.name.trim());
        attr_ids.push((conn.last_insert_rowid(), atype, col));
    }

    let mut count = 0usize;
    for row in &rows {
        if row.iter().all(|v| v.trim().is_empty()) {
            continue;
        }
        conn.execute("INSERT INTO notes (collection_id) VALUES (?1)", params![cid])
            .map_err(|e| e.to_string())?;
        let nid = conn.last_insert_rowid();
        let vals: Vec<NoteValue> = attr_ids
            .iter()
            .filter_map(|(aid, atype, col)| {
                let raw = col
                    .and_then(|c| row.get(c))
                    .map(String::as_str)
                    .unwrap_or("");
                let stored = match atype.as_str() {
                    "image" | "audio" => import_media(raw),
                    _ => raw.trim().to_string(),
                };
                (!stored.is_empty()).then(|| NoteValue { attribute_id: *aid, value: stored })
            })
            .collect();
        write_note_values(&conn, nid, &vals);
        count += 1;
    }

    Ok(FolderImportSummary { name, notes: count, media: media_count })
}

// ---------- QuizApp package export (collection → <Name>.quizpack.zip) ----------
//
// Emits the exact QuizApp package-format-v1 contract from docs/quizapp-ipad.md:
// a `<Name>.quizpack/` folder (manifest.json + fixed-column items.csv + assets/)
// zipped for AirDrop. Only collections whose schema matches the QuizApp role
// columns qualify — the frontend hides the button otherwise.

/// The one structure QuizApp v1 understands. The frontend duplicates this list
/// for button visibility; keep the two in sync.
const QUIZPACK_COLUMNS: [&str; 8] = [
    "title", "front_text", "front_image", "back_text", "back_image",
    "name_ru", "name_en", "name_es",
];

fn kebab(s: &str) -> String {
    let mut out = String::new();
    for c in s.trim().to_lowercase().chars() {
        if c.is_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    out.trim_matches('-').to_string()
}

fn csv_escape(s: &str) -> String {
    if s.contains(',') || s.contains('"') || s.contains('\n') {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

#[derive(Serialize)]
pub struct QuizpackSummary {
    pub path: String,
    pub items: usize,
}

#[tauri::command]
pub fn export_quizpack(
    app: AppHandle,
    db: State<Db>,
    id: i64,
    dest_zip: String,
) -> Result<QuizpackSummary, String> {
    let conn = db.conn();
    let name: String = conn
        .query_row("SELECT name FROM collections WHERE id=?1", params![id], |r| r.get(0))
        .map_err(|e| e.to_string())?;

    // attribute name -> (id, atype), and verify the schema is the QuizApp one.
    let mut attrs: HashMap<String, (i64, String)> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT id, name, atype FROM attributes WHERE collection_id=?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![id], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
            })
            .map_err(|e| e.to_string())?;
        for row in rows.flatten() {
            attrs.insert(row.1.clone(), (row.0, row.2));
        }
    }
    for col in QUIZPACK_COLUMNS {
        if !attrs.contains_key(col) {
            return Err(format!("collection is missing the '{col}' attribute — not a QuizApp-shaped collection"));
        }
    }

    // Stage the package folder next to the destination zip.
    let dest = std::path::PathBuf::from(&dest_zip);
    let stage_root = std::env::temp_dir().join(format!("quizpack-{}", uuid::Uuid::new_v4().simple()));
    let pack_dir = stage_root.join(format!("{}.quizpack", name));
    let assets_dir = pack_dir.join("assets");
    std::fs::create_dir_all(&assets_dir).map_err(|e| e.to_string())?;

    let manifest = serde_json::json!({
        "format": "quizapp-package", "version": 1,
        "name": name,
        "languages": ["ru", "en", "es"],
        "orientation": "horizontal",
    });
    std::fs::write(
        pack_dir.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .map_err(|e| e.to_string())?;

    let media_src = crate::media::media_dir(&app);
    let mut used_ids: HashMap<String, usize> = HashMap::new();
    let mut csv_out = String::from("id,front_image,front_text,back_image,back_text,name_ru,name_en,name_es\n");
    let mut items = 0usize;

    // Copy a bare media filename from the store into assets/, return the csv path.
    let copy_media = |file: &str| -> String {
        let file = file.trim();
        if file.is_empty() {
            return String::new();
        }
        if std::fs::copy(media_src.join(file), assets_dir.join(file)).is_ok() {
            format!("assets/{file}")
        } else {
            String::new()
        }
    };

    for nid in collection_note_ids(&conn, id) {
        let values: HashMap<i64, String> = load_note_values(&conn, nid).into_iter().collect();
        let val = |col: &str| -> String {
            let (aid, atype) = &attrs[col];
            let raw = values.get(aid).cloned().unwrap_or_default();
            match atype.as_str() {
                "longtext" => strip_html(&raw).trim().to_string(),
                _ => raw.trim().to_string(),
            }
        };

        let title = val("title");
        // Stable item id: kebab of the title (QuizApp keys play history on it).
        let mut item_id = kebab(&title);
        if item_id.is_empty() {
            item_id = format!("note-{nid}");
        }
        let n = used_ids.entry(item_id.clone()).or_insert(0);
        *n += 1;
        if *n > 1 {
            item_id = format!("{item_id}-{n}");
        }

        let row = [
            item_id,
            copy_media(&val("front_image")),
            val("front_text"),
            copy_media(&val("back_image")),
            val("back_text"),
            val("name_ru"),
            val("name_en"),
            val("name_es"),
        ];
        csv_out.push_str(&row.iter().map(|f| csv_escape(f)).collect::<Vec<_>>().join(","));
        csv_out.push('\n');
        items += 1;
    }
    std::fs::write(pack_dir.join("items.csv"), csv_out).map_err(|e| e.to_string())?;

    // Zip with macOS ditto (no zip crate needed; VocApp is macOS-only).
    let _ = std::fs::remove_file(&dest);
    let status = std::process::Command::new("/usr/bin/ditto")
        .args(["-c", "-k", "--sequesterRsrc"])
        .arg(&pack_dir)
        .arg(&dest)
        .status()
        .map_err(|e| format!("ditto failed to start: {e}"))?;
    let _ = std::fs::remove_dir_all(&stage_root);
    if !status.success() {
        return Err("zipping the package failed".into());
    }

    Ok(QuizpackSummary { path: dest_zip, items })
}
