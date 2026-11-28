# VocApp — architecture

Tauri v2 desktop app: Rust owns OS integration, storage, and heavy logic; a React 19 + TypeScript + Vite frontend (WKWebView) owns the UI. Two windows: the main app and the frameless always-on-top capture popup.

## Code layout

```
src/                     # frontend
  main/                  #   main window: MainApp, Study, Glossaries (decks), Collections,
                         #   Stats, Settings (+ collections/: NoteEditor, SchemaEditor, …)
  popup/PopupApp.tsx     #   capture popup
  components/            #   RichTextEditor, RichHtml, ImageOcclusion, LookupPanel, Lightbox
  api.ts / types.ts      #   typed invoke() wrappers / shared types
  media.ts               #   media-URL resolution & preloading (see invariants)
src-tauri/src/
  lib.rs                 # app setup, windows, tray, hotkeys, command registry
  db.rs                  # SQLite (rusqlite) schema+migrations, card/deck CRUD, study commands
  srs.rs                 # scheduling engine (pure, unit-tested)
  collections.rs         # Collections/Notes layer + card materialization + quizpack export
  lookup.rs              # translation/definition source chain + cache
  selection.rs           # desktop selection capture (AX → synthetic ⌘C fallback)
  anki_import.rs         # .apkg import via Python sidecar (resources/anki_convert.py)
  storage.rs             # relocatable data root (pointer file) + Data-location commands
  media.rs / tts.rs / csv_mirror.rs / reminder.rs
```

## Storage layout (`storage.rs`)

All live data sits under one **data root**: `vocapp.db`, the `media/` store, and the
`Glossaries/` CSV mirror. The root is resolved from `location.json` — a pointer kept in the
fixed OS app-data dir (`~/Library/Application Support/com.dvoronov.vocapp`), defaulting there
when absent, and relocatable via Settings → Data location (copies data, rewrites the pointer,
restarts). The pointer file and the regenerable `anki-env/` venv always stay in the app-data
dir, never in the relocatable root. On startup the asset-protocol scope is widened at runtime
to the resolved `media/` dir so images/audio load from a relocated root.

## Data model (SQLite, source of truth)

- `glossaries` (decks: name, lang pair, `kind`) · `cards` (fields + SRS state: `ease`,
  `interval_days`, `status`, `due_at`, counts; rich kinds keep a `content` JSON column;
  nullable `note_id` links derived cards) · `review_log` (every grade: mode, direction,
  correct) · `sessions` · `lookup_cache` · `settings` (key/value).
- Collections layer: `collections`, `attributes`, `notes`, `note_values` (one row per
  note×attribute), plus deck↔collection links and per-card recipes.
- `content` JSON per kind — frontback `{front, back, context?}` · cloze `{text, group?, context?}`
  · image `{image, stickers[], mode, target[]}`.
- CSV mirrors regenerate per deck on every mutation (`csv_mirror.rs`, atomic replace).

## SRS engine (`srs.rs`)

SM-2 variant, three-way grade (`again` / `hard` / `good`), one schedule per card:

- **good:** interval <1d → 1d → 3d → ×ease (rounded); ease +0.03 (cap 2.8); learned at ≥21d.
- **hard:** interval and ease unchanged; due one interval out (sub-day cards: 10 min).
- **again:** ease −0.2 (floor 1.3); interval resets to 0; due +10 min if interval was <1d,
  else **+1 day** (review-card lapses don't fall back to the 10-minute loop).

`review_log` keeps full history (`correct` = not-again), so the algorithm can be swapped
(e.g. FSRS) without schema loss. The frontend re-queues missed cards within a run; only the
first grade per card per run hits the engine. The in-run re-queue is intended behavior (a study
session spans several runs); the +1-day lapse due date is what keeps a lapsed review card out of
the next run.

## Media pipeline & rendering invariants

Media files live in `<data-root>/media/<uuid>.<ext>` (see Storage layout); HTML references
them as `<img|audio data-media="name">`, resolved to Tauri asset-protocol URLs at render time.

- **Never mutate DOM inside a `dangerouslySetInnerHTML` subtree.** React re-commits that
  innerHTML on unrelated re-renders and silently wipes imperative attributes. Resolution
  therefore *bakes URLs into the HTML string* (`resolveMediaHtml`) before rendering;
  imperative hydration (`hydrateMedia`) exists only for DOM React doesn't manage (the
  contentEditable editor). `serializeHtml` strips volatile attrs before persisting.
- **State that must switch together with a prop must be set in the same render batch**, not
  reconciled in a `useEffect` afterwards — effects run after paint, so effect-as-reset shows
  one stale frame (this leaked flip-card answers once). `RichHtml` also paints nothing while
  its media is unresolved, and Study preloads the next card's media during the current card.
- WKWebView quirks: `window.confirm`/`alert` are no-ops (two-click confirms instead);
  `speechSynthesis` is dead (TTS is Rust-side); mic needs `NSMicrophoneUsageDescription`.

## Selection capture (`selection.rs`)

AX first (`kAXSelectedTextAttribute`; empty-success treated as failure), then fallback: wait
for hotkey modifiers to release → synthetic ⌘C via `CGEvent` (covered by the Accessibility
grant) → detect via `NSPasteboard.changeCount()` → read & restore the clipboard.

`open_popup` never seeds the lookup input from a clipboard image (`clipboard_has_image`
guard) — pasting an image into it freezes the app.

## Lookup (`lookup.rs`)

Chain: Google gtx endpoint (primary) → dictionaryapi.dev (IPA + enrichment) → Datamuse (synonyms) →
Wiktionary REST (definitions fallback) → MyMemory (last-resort MT). Merged, cache-first
(`lookup_cache`). Language flow: non-English → English; English → definition + Ru translation as
two entries. Full flow, per-attribute sources, and provider details:
[modules/translation-process](modules/translation-process.md) + [research/providers](research/providers.md).

## Anki import

Rust drives `resources/anki_convert.py` (official `anki` PyPI package in a `$APPDATA/anki-env`
venv, bootstrapped on first use). The sidecar emits *structured* notes (note-type, ordered
fields, values, tags; media rewritten to `data-media`). Rust routes: cloze note types → cloze
deck; other note types → one Collection each with inferred attribute types. The whole import
is one SQLite transaction.

## QuizApp package contract

`export_quizpack` (button on QuizApp-shaped collections) emits a zipped folder consumed by the
separate QuizApp iPad app — this format is the only coupling between the two codebases:

```
<Name>.quizpack/
  manifest.json   # { format: "quizapp-package", version: 1, name, languages: [ru,en,es], orientation }
  items.csv       # id,front_image,front_text,back_image,back_text,name_ru,name_en,name_es
  assets/         # images by relative path
```

Faces may carry image and/or text; names are spoken on-device (no audio shipped).

## Build, signing, tests

Signed with the stable local identity **"VocApp Dev"** so the macOS Accessibility grant
survives rebuilds — process and TCC details in [build-and-signing.md](build-and-signing.md).
`cargo test --lib` (from `src-tauri/`) covers SRS, parsing, CSV mirroring; `npx tsc --noEmit`
for the frontend. Verification is driving the real app, not tests alone.
