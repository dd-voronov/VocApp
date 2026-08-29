use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::db::{self, Db};

const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) VocApp/0.1 (personal vocabulary app)";

/// Languages the user actually works with. When auto-detection lands outside
/// this set (gtx loves answering "pt" for words that exist in both Spanish
/// and Portuguese), we retry with these languages explicitly and keep the
/// first interpretation that produces dictionary entries.
const PREFERRED_SRC_LANGS: [&str; 3] = ["en", "es", "ru"];
const DETECTION_RETRY_LANGS: [&str; 2] = ["es", "ru"];

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct TransCandidate {
    pub text: String,
    pub back_translations: Vec<String>,
    pub frequency: f64,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct PosTranslations {
    pub pos: String,
    pub candidates: Vec<TransCandidate>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct DefEntry {
    pub text: String,
    pub example: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct PosDefinitions {
    pub pos: String,
    pub entries: Vec<DefEntry>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct PosSynonyms {
    pub pos: String,
    pub words: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct LookupResult {
    pub term: String,
    pub detected_lang: String,
    pub target_lang: String,
    /// Plain machine translation of the full input (always present on success).
    pub translation: String,
    /// Phonetic IPA (e.g. `[prʲɪˈvʲet]`). Google provides none — filled off-path
    /// by `enrich_ipa`.
    pub transcription: Option<String>,
    /// Romanization of a non-Latin source (e.g. `privet`), from Google.
    pub transliteration: Option<String>,
    pub translations: Vec<PosTranslations>,
    pub definitions: Vec<PosDefinitions>,
    pub synonyms: Vec<PosSynonyms>,
    pub examples: Vec<String>,
    pub sources: Vec<String>,
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(UA)
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .expect("reqwest client")
}

// ---------- gtx (Google Translate unofficial) ----------

async fn fetch_gtx(text: &str, sl: &str, tl: &str) -> Result<Value, String> {
    let url = format!(
        "https://translate.googleapis.com/translate_a/single?client=gtx&sl={}&tl={}&dt=t&dt=bd&dt=rm&dt=md&dt=ss&dt=ex&dj=1&q={}",
        sl,
        tl,
        urlencoding::encode(text)
    );
    let resp = client().get(&url).send().await.map_err(|e| format!("gtx: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("gtx: HTTP {}", resp.status()));
    }
    resp.json::<Value>().await.map_err(|e| format!("gtx parse: {e}"))
}

fn s(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

/// Parse the `dj=1` (JSON object) shape of the gtx response.
fn parse_gtx(term: &str, tl: &str, v: &Value) -> LookupResult {
    let mut r = LookupResult {
        term: term.to_string(),
        target_lang: tl.to_string(),
        detected_lang: s(&v["src"]),
        sources: vec!["google".into()],
        ..Default::default()
    };

    // sentences: [{trans, orig}, ..., {translit, src_translit}]
    if let Some(sentences) = v["sentences"].as_array() {
        for sent in sentences {
            let t = s(&sent["trans"]);
            if !t.is_empty() {
                r.translation.push_str(&t);
            }
            let st = s(&sent["src_translit"]);
            if !st.is_empty() {
                r.transliteration = Some(st);
            }
        }
    }

    // dict: [{pos, terms, entry: [{word, reverse_translation, score}]}]
    if let Some(dict) = v["dict"].as_array() {
        for group in dict {
            let mut pg = PosTranslations {
                pos: s(&group["pos"]),
                candidates: vec![],
            };
            if let Some(entries) = group["entry"].as_array() {
                for e in entries {
                    pg.candidates.push(TransCandidate {
                        text: s(&e["word"]),
                        back_translations: e["reverse_translation"]
                            .as_array()
                            .map(|a| a.iter().map(s).collect())
                            .unwrap_or_default(),
                        frequency: e["score"].as_f64().unwrap_or(0.0),
                    });
                }
            }
            if !pg.candidates.is_empty() {
                r.translations.push(pg);
            }
        }
    }

    // definitions: [{pos, entry: [{gloss, example}]}]
    if let Some(defs) = v["definitions"].as_array() {
        for group in defs {
            let mut pd = PosDefinitions {
                pos: s(&group["pos"]),
                entries: vec![],
            };
            if let Some(entries) = group["entry"].as_array() {
                for e in entries {
                    let text = s(&e["gloss"]);
                    if !text.is_empty() {
                        pd.entries.push(DefEntry {
                            text,
                            example: e["example"].as_str().map(String::from),
                        });
                    }
                }
            }
            if !pd.entries.is_empty() {
                r.definitions.push(pd);
            }
        }
    }

    // synsets: [{pos, entry: [{synonym: [..]}]}]
    if let Some(syns) = v["synsets"].as_array() {
        for group in syns {
            let mut ps = PosSynonyms {
                pos: s(&group["pos"]),
                words: vec![],
            };
            if let Some(entries) = group["entry"].as_array() {
                for e in entries {
                    if let Some(words) = e["synonym"].as_array() {
                        for w in words.iter().take(6) {
                            let w = s(w);
                            if !w.is_empty() && !ps.words.contains(&w) {
                                ps.words.push(w);
                            }
                        }
                    }
                }
            }
            if !ps.words.is_empty() {
                ps.words.truncate(12);
                r.synonyms.push(ps);
            }
        }
    }

    // examples: {example: [{text}]}
    if let Some(examples) = v["examples"]["example"].as_array() {
        for e in examples.iter().take(5) {
            let t = s(&e["text"]).replace("<b>", "").replace("</b>", "");
            if !t.is_empty() {
                r.examples.push(t);
            }
        }
    }

    r
}

// ---------- dictionaryapi.dev (English IPA fallback) ----------

async fn fetch_dictionaryapi(word: &str) -> Result<Value, String> {
    let url = format!(
        "https://api.dictionaryapi.dev/api/v2/entries/en/{}",
        urlencoding::encode(word)
    );
    let resp = client().get(&url).send().await.map_err(|e| format!("dictapi: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("dictapi: HTTP {}", resp.status()));
    }
    resp.json::<Value>().await.map_err(|e| format!("dictapi parse: {e}"))
}

// ---------- IPA enrichment (off the blocking lookup path) ----------

/// PRIMARY provider (all languages): freedictionaryapi.com. Fetch the raw
/// entries JSON for `word` in `lang`; `None` on any network/parse failure.
async fn fetch_freedict(word: &str, lang: &str) -> Option<Value> {
    let url = format!(
        "https://freedictionaryapi.com/api/v1/entries/{}/{}",
        lang,
        urlencoding::encode(word)
    );
    let resp = client().get(&url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    resp.json().await.ok()
}

/// Extract the best IPA transcription from a freedictionaryapi.com response.
async fn fetch_ipa_freedict(word: &str, lang: &str) -> Option<String> {
    ipa_from_freedict(&fetch_freedict(word, lang).await?)
}

/// Collect every `type == "ipa"` pronunciation across all entries, then pick by
/// accent-tag preference: "General American" → "Received Pronunciation" → first.
fn ipa_from_freedict(v: &Value) -> Option<String> {
    let entries = v["entries"].as_array()?;
    let mut candidates: Vec<(String, String)> = vec![]; // (ipa text, joined tags)
    for entry in entries {
        let Some(prons) = entry["pronunciations"].as_array() else { continue };
        for p in prons {
            if s(&p["type"]) != "ipa" {
                continue;
            }
            let text = s(&p["text"]);
            if text.is_empty() {
                continue;
            }
            let tags = p["tags"]
                .as_array()
                .map(|a| a.iter().map(s).collect::<Vec<_>>().join(" "))
                .unwrap_or_default();
            candidates.push((text, tags));
        }
    }
    candidates
        .iter()
        .find(|(_, tags)| tags.contains("General American"))
        .or_else(|| candidates.iter().find(|(_, tags)| tags.contains("Received Pronunciation")))
        .or_else(|| candidates.first())
        .map(|(text, _)| text.clone())
}

/// FALLBACK provider (English only): dictionaryapi.dev. First non-empty
/// `phonetics[].text` across the entry array.
async fn fetch_ipa_dictapi(word: &str) -> Option<String> {
    let v = fetch_dictionaryapi(word).await.ok()?;
    ipa_from_dictapi(&v)
}

fn ipa_from_dictapi(v: &Value) -> Option<String> {
    for entry in v.as_array()? {
        let Some(phonetics) = entry["phonetics"].as_array() else { continue };
        for p in phonetics {
            let text = s(&p["text"]);
            if !text.is_empty() {
                return Some(text);
            }
        }
    }
    None
}

/// Race two already-spawned provider tasks, returning the first valid (non-empty)
/// IPA either produces. A task finishing without IPA drops out of the race
/// (guarded off) so the other keeps going; `None` only once both are exhausted.
async fn race_first_ipa(
    primary: Option<tokio::task::JoinHandle<Option<String>>>,
    fallback: Option<tokio::task::JoinHandle<Option<String>>>,
) -> Option<String> {
    match (primary, fallback) {
        (None, None) => None,
        (Some(h), None) | (None, Some(h)) => h.await.ok().flatten(),
        (Some(mut a), Some(mut b)) => {
            let mut a_live = true;
            let mut b_live = true;
            loop {
                if !a_live && !b_live {
                    return None;
                }
                tokio::select! {
                    ra = &mut a, if a_live => match ra {
                        Ok(Some(ipa)) => return Some(ipa),
                        _ => a_live = false,
                    },
                    rb = &mut b, if b_live => match rb {
                        Ok(Some(ipa)) => return Some(ipa),
                        _ => b_live = false,
                    },
                }
            }
        }
    }
}

/// Fetch a phonetic IPA transcription for `word` in `lang`, off the blocking
/// lookup path, via a hedged two-provider race.
///
/// t=0 the primary (freedictionaryapi.com, all languages) starts. If it yields
/// IPA within 2.5s that wins immediately. If it instead errors early or 2.5s
/// pass with no answer, the English-only fallback (dictionaryapi.dev) is *also*
/// started without cancelling the still-pending primary, and the first of the
/// two to produce IPA wins. A hard 8s deadline yields `Ok(None)`. Individual
/// provider failures never fail the command — worst case is `Ok(None)`.
#[tauri::command]
pub async fn enrich_ipa(word: String, lang: String) -> Result<Option<String>, String> {
    let stagger = std::time::Duration::from_millis(2500);
    let overall = std::time::Duration::from_secs(8);

    let raced = tokio::time::timeout(overall, async move {
        let wp = word.clone();
        let lp = lang.clone();
        let mut primary = tokio::spawn(async move { fetch_ipa_freedict(&wp, &lp).await });

        // Phase 1: race the primary against the 2.5s stagger. On timeout keep the
        // handle alive (never dropped) so it goes on racing in phase 2.
        let primary_remaining = match tokio::time::timeout(stagger, &mut primary).await {
            Ok(Ok(Some(ipa))) => return Some(ipa),
            Ok(_) => None,            // completed with no IPA, or task panicked
            Err(_) => Some(primary),  // still pending
        };

        // Phase 2: hedge with the English-only fallback and take whichever
        // (fallback or the still-pending primary) produces IPA first.
        let fallback = if lang == "en" {
            let wf = word.clone();
            Some(tokio::spawn(async move { fetch_ipa_dictapi(&wf).await }))
        } else {
            None
        };

        race_first_ipa(primary_remaining, fallback).await
    })
    .await;

    Ok(raced.unwrap_or(None))
}

// ---------- Wiktionary REST (durable definitions fallback) ----------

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

async fn fetch_wiktionary(word: &str, lang: &str) -> Result<Vec<PosDefinitions>, String> {
    let url = format!(
        "https://en.wiktionary.org/api/rest_v1/page/definition/{}",
        urlencoding::encode(word)
    );
    let resp = client().get(&url).send().await.map_err(|e| format!("wikt: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("wikt: HTTP {}", resp.status()));
    }
    let v: Value = resp.json().await.map_err(|e| format!("wikt parse: {e}"))?;
    let mut result = vec![];
    if let Some(groups) = v[lang].as_array() {
        for g in groups {
            let mut pd = PosDefinitions {
                pos: s(&g["partOfSpeech"]).to_lowercase(),
                entries: vec![],
            };
            if let Some(defs) = g["definitions"].as_array() {
                for d in defs.iter().take(4) {
                    let text = strip_html(&s(&d["definition"]));
                    if !text.is_empty() {
                        let example = d["parsedExamples"]
                            .as_array()
                            .and_then(|a| a.first())
                            .map(|e| strip_html(&s(&e["example"])))
                            .filter(|e| !e.is_empty());
                        pd.entries.push(DefEntry { text, example });
                    }
                }
            }
            if !pd.entries.is_empty() {
                result.push(pd);
            }
        }
    }
    Ok(result)
}

// ---------- Extras enrichment (definitions / synonyms / examples, off-path) ----------

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct EnrichExtras {
    pub definitions: Vec<PosDefinitions>,
    pub synonyms: Vec<PosSynonyms>,
    pub examples: Vec<String>,
}

/// FALLBACK provider (English only): Datamuse related-synonyms. Returns the
/// `word` fields; `None` on any failure or an empty list.
async fn fetch_datamuse_synonyms(word: &str) -> Option<Vec<String>> {
    let url = format!(
        "https://api.datamuse.com/words?rel_syn={}&max=12",
        urlencoding::encode(word)
    );
    let resp = client().get(&url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let v: Value = resp.json().await.ok()?;
    let words: Vec<String> = v
        .as_array()?
        .iter()
        .filter_map(|e| e["word"].as_str().map(String::from))
        .filter(|w| !w.is_empty())
        .collect();
    (!words.is_empty()).then_some(words)
}

/// Group definitions by `partOfSpeech`, up to 4 senses per group, carrying the
/// first example sentence of each sense when present.
fn defs_from_freedict(v: &Value) -> Vec<PosDefinitions> {
    let Some(entries) = v["entries"].as_array() else { return vec![] };
    let mut out: Vec<PosDefinitions> = vec![];
    for entry in entries {
        let pos = s(&entry["partOfSpeech"]).to_lowercase();
        let Some(senses) = entry["senses"].as_array() else { continue };
        let idx = match out.iter().position(|g| g.pos == pos) {
            Some(i) => i,
            None => {
                out.push(PosDefinitions { pos, entries: vec![] });
                out.len() - 1
            }
        };
        for sense in senses {
            if out[idx].entries.len() >= 4 {
                break;
            }
            let text = s(&sense["definition"]);
            if text.is_empty() {
                continue;
            }
            let example = sense["examples"]
                .as_array()
                .and_then(|a| a.first())
                .map(s)
                .filter(|e| !e.is_empty());
            out[idx].entries.push(DefEntry { text, example });
        }
    }
    out.retain(|g| !g.entries.is_empty());
    out
}

/// Collect synonyms per part of speech (entry-level and sense-level), deduped,
/// capped at 12 per group.
fn synonyms_from_freedict(v: &Value) -> Vec<PosSynonyms> {
    let Some(entries) = v["entries"].as_array() else { return vec![] };
    let mut out: Vec<PosSynonyms> = vec![];
    for entry in entries {
        let pos = s(&entry["partOfSpeech"]).to_lowercase();
        let mut raw: Vec<String> = vec![];
        if let Some(syns) = entry["synonyms"].as_array() {
            raw.extend(syns.iter().map(s));
        }
        if let Some(senses) = entry["senses"].as_array() {
            for sense in senses {
                if let Some(syns) = sense["synonyms"].as_array() {
                    raw.extend(syns.iter().map(s));
                }
            }
        }
        let idx = match out.iter().position(|g| g.pos == pos) {
            Some(i) => i,
            None => {
                out.push(PosSynonyms { pos, words: vec![] });
                out.len() - 1
            }
        };
        for w in raw {
            if out[idx].words.len() >= 12 {
                break;
            }
            if !w.is_empty() && !out[idx].words.contains(&w) {
                out[idx].words.push(w);
            }
        }
    }
    out.retain(|g| !g.words.is_empty());
    out
}

/// Collect example sentences across all senses, deduped, capped at 5.
fn examples_from_freedict(v: &Value) -> Vec<String> {
    let Some(entries) = v["entries"].as_array() else { return vec![] };
    let mut out: Vec<String> = vec![];
    for entry in entries {
        let Some(senses) = entry["senses"].as_array() else { continue };
        for sense in senses {
            let Some(examples) = sense["examples"].as_array() else { continue };
            for e in examples {
                if out.len() >= 5 {
                    return out;
                }
                let t = s(e);
                if !t.is_empty() && !out.contains(&t) {
                    out.push(t);
                }
            }
        }
    }
    out
}

/// Harvest example sentences carried on already-parsed definition groups
/// (Wiktionary's `parsedExamples`), deduped, capped at 5.
fn examples_from_defs(defs: &[PosDefinitions]) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for pd in defs {
        for e in &pd.entries {
            if out.len() >= 5 {
                return out;
            }
            if let Some(ex) = &e.example {
                if !ex.is_empty() && !out.contains(ex) {
                    out.push(ex.clone());
                }
            }
        }
    }
    out
}

/// Fill each still-needed attribute of `out` from a freedict response, clearing
/// its `need_*` flag once satisfied.
fn apply_freedict(
    v: &Value,
    out: &mut EnrichExtras,
    need_def: &mut bool,
    need_syn: &mut bool,
    need_ex: &mut bool,
) {
    if *need_def {
        let d = defs_from_freedict(v);
        if !d.is_empty() {
            out.definitions = d;
            *need_def = false;
        }
    }
    if *need_syn {
        let sy = synonyms_from_freedict(v);
        if !sy.is_empty() {
            out.synonyms = sy;
            *need_syn = false;
        }
    }
    if *need_ex {
        let e = examples_from_freedict(v);
        if !e.is_empty() {
            out.examples = e;
            *need_ex = false;
        }
    }
}

/// Supply `definitions` / `synonyms` / `examples` off the blocking lookup path,
/// only for the attributes the caller reports still empty (Google gave nothing).
///
/// PRIMARY (all languages) is freedictionaryapi.com, fetched once. If it hasn't
/// answered within 2.5s (or errors), the English-only fallbacks for whatever is
/// still empty are hedged in *without* cancelling the pending primary —
/// Wiktionary (definitions + example quotes) and Datamuse (synonyms) — and each
/// attribute is filled by whichever source yields it first. A hard 8s deadline
/// returns whatever was gathered so far. Individual provider failures never fail
/// the command; worst case is an empty/partial `EnrichExtras`.
#[tauri::command]
pub async fn enrich_extras(
    word: String,
    lang: String,
    need_definitions: bool,
    need_synonyms: bool,
    need_examples: bool,
) -> Result<EnrichExtras, String> {
    if !need_definitions && !need_synonyms && !need_examples {
        return Ok(EnrichExtras::default());
    }
    let stagger = std::time::Duration::from_millis(2500);
    let overall = std::time::Duration::from_secs(8);

    // Shared mirror so a hard-deadline timeout still returns partial progress.
    let acc = std::sync::Arc::new(std::sync::Mutex::new(EnrichExtras::default()));
    let acc_inner = acc.clone();

    let _ = tokio::time::timeout(overall, async move {
        let mut out = EnrichExtras::default();
        let mut need_def = need_definitions;
        let mut need_syn = need_synonyms;
        let mut need_ex = need_examples;
        let sync = |out: &EnrichExtras| *acc_inner.lock().unwrap() = out.clone();

        let wp = word.clone();
        let lp = lang.clone();
        let mut primary = tokio::spawn(async move { fetch_freedict(&wp, &lp).await });

        // Phase 1: give the primary up to `stagger` before hedging; keep its
        // handle alive on timeout so it keeps racing in phase 2.
        let primary_remaining = match tokio::time::timeout(stagger, &mut primary).await {
            Ok(Ok(Some(v))) => {
                apply_freedict(&v, &mut out, &mut need_def, &mut need_syn, &mut need_ex);
                sync(&out);
                None
            }
            Ok(_) => None,           // completed with nothing / panicked
            Err(_) => Some(primary), // still pending
        };
        if !need_def && !need_syn && !need_ex {
            return;
        }

        // Phase 2: hedge the English-only fallbacks for whatever is still empty
        // and race them against the still-pending primary — first source to
        // answer an attribute fills it. Nothing is awaited in a fixed order, so
        // a hung primary can never strand a fallback that already completed
        // (all live under the shared 8s deadline).
        let english = lang == "en";
        let mut primary = primary_remaining;
        let mut wikt = if english && (need_def || need_ex) {
            let ww = word.clone();
            Some(tokio::spawn(async move { fetch_wiktionary(&ww, "en").await.ok() }))
        } else {
            None
        };
        let mut datamuse = if english && need_syn {
            let wd = word.clone();
            Some(tokio::spawn(async move { fetch_datamuse_synonyms(&wd).await }))
        } else {
            None
        };

        while (need_def || need_syn || need_ex)
            && (primary.is_some() || wikt.is_some() || datamuse.is_some())
        {
            tokio::select! {
                r = async { primary.as_mut().unwrap().await }, if primary.is_some() => {
                    primary = None;
                    if let Ok(Some(v)) = r {
                        apply_freedict(&v, &mut out, &mut need_def, &mut need_syn, &mut need_ex);
                        sync(&out);
                    }
                }
                r = async { wikt.as_mut().unwrap().await }, if wikt.is_some() => {
                    wikt = None;
                    if let Ok(Some(defs)) = r {
                        let mut changed = false;
                        if need_def && !defs.is_empty() {
                            out.definitions = defs.clone();
                            need_def = false;
                            changed = true;
                        }
                        if need_ex {
                            let ex = examples_from_defs(&defs);
                            if !ex.is_empty() {
                                out.examples = ex;
                                need_ex = false;
                                changed = true;
                            }
                        }
                        if changed {
                            sync(&out);
                        }
                    }
                }
                r = async { datamuse.as_mut().unwrap().await }, if datamuse.is_some() => {
                    datamuse = None;
                    if let Ok(Some(words)) = r {
                        if need_syn && !words.is_empty() {
                            out.synonyms = vec![PosSynonyms { pos: String::new(), words }];
                            need_syn = false;
                            sync(&out);
                        }
                    }
                }
            }
        }
    })
    .await;

    let out = acc.lock().map(|g| g.clone()).unwrap_or_default();
    Ok(out)
}

// ---------- MyMemory (last-resort plain translation) ----------

async fn fetch_mymemory(text: &str, sl: &str, tl: &str) -> Result<String, String> {
    let url = format!(
        "https://api.mymemory.translated.net/get?q={}&langpair={}|{}",
        urlencoding::encode(text),
        sl,
        tl
    );
    let resp = client().get(&url).send().await.map_err(|e| format!("mymemory: {e}"))?;
    let v: Value = resp.json().await.map_err(|e| format!("mymemory parse: {e}"))?;
    let t = s(&v["responseData"]["translatedText"]);
    if t.is_empty() {
        Err("mymemory: empty".into())
    } else {
        Ok(t)
    }
}

// ---------- orchestration ----------

/// Look up `text`. `source_lang` may be "auto"; `target_lang` is required.
#[tauri::command]
pub async fn lookup(
    app: AppHandle,
    text: String,
    source_lang: String,
    target_lang: String,
) -> Result<LookupResult, String> {
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err("empty text".into());
    }
    let cache_key = format!("{}|{}|{}", source_lang, target_lang, text.to_lowercase());

    // Cache first (offline-friendly and gtx-friendly).
    {
        let db = app.state::<Db>();
        let conn = db.conn();
        if let Some(cached) = db::cache_get(&conn, &cache_key) {
            if let Ok(r) = serde_json::from_str::<LookupResult>(&cached) {
                return Ok(r);
            }
        }
    }

    let is_single_word = text.split_whitespace().count() <= 3;

    let mut result = match fetch_gtx(&text, &source_lang, &target_lang).await {
        Ok(v) => parse_gtx(&text, &target_lang, &v),
        Err(gtx_err) => {
            // Fallback: Wiktionary definitions + MyMemory translation.
            let mut r = LookupResult {
                term: text.clone(),
                detected_lang: if source_lang == "auto" { "en".into() } else { source_lang.clone() },
                target_lang: target_lang.clone(),
                ..Default::default()
            };
            let sl = if source_lang == "auto" { "en" } else { &source_lang };
            if let Ok(t) = fetch_mymemory(&text, sl, &target_lang).await {
                r.translation = t;
                r.sources.push("mymemory".into());
            }
            if is_single_word {
                if let Ok(defs) = fetch_wiktionary(&text, &r.detected_lang.clone()).await {
                    if !defs.is_empty() {
                        r.definitions = defs;
                        r.sources.push("wiktionary".into());
                    }
                }
            }
            if r.translation.is_empty() && r.definitions.is_empty() {
                return Err(format!("all sources failed ({gtx_err})"));
            }
            r
        }
    };

    // Detection override: prefer the user's languages over lookalikes
    // (es over pt/ca/gl, ru over uk/bg …) when the explicit interpretation
    // yields real dictionary entries.
    if source_lang == "auto"
        && is_single_word
        && !PREFERRED_SRC_LANGS.contains(&result.detected_lang.as_str())
    {
        for pl in DETECTION_RETRY_LANGS {
            if pl == target_lang {
                continue;
            }
            if let Ok(v) = fetch_gtx(&text, pl, &target_lang).await {
                let cand = parse_gtx(&text, &target_lang, &v);
                if !cand.translations.is_empty() {
                    result = cand;
                    break;
                }
            }
        }
    }

    // Explain mode (target == source): gtx serves same-language definitions
    // for en/es but not for e.g. ru — fall back to Wiktionary (English-worded
    // definitions of the term; the best keyless source available).
    if result.detected_lang == result.target_lang
        && result.definitions.is_empty()
        && is_single_word
    {
        if let Ok(defs) = fetch_wiktionary(&text, &result.detected_lang.clone()).await {
            if !defs.is_empty() {
                result.definitions = defs;
                result.sources.push("wiktionary".into());
            }
        }
    }

    // Cache success.
    {
        let db = app.state::<Db>();
        let conn = db.conn();
        if let Ok(json) = serde_json::to_string(&result) {
            db::cache_put(&conn, &cache_key, &json);
        }
    }

    Ok(result)
}
