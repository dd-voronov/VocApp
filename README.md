# VocApp

A macOS menu-bar app for capturing, translating/explaining, and learning vocabulary with spaced repetition. Inspired by the Rememberry Chrome extension, generalized to the whole desktop. Free/open data sources only — no API keys, no per-request costs.

## How it works

1. **Capture** — select a word anywhere (browser, PDF, Slack) and press <kbd>⌃⌘T</kbd>. A popup appears with the word already translated: transcription, pronunciation, translations grouped by part of speech, definition, synonyms, examples. Nothing selected? Same hotkey opens an empty input (great for words heard in videos).
2. **Save** — tick the translations/definition you want and press <kbd>⌃⌘S</kbd> (or the Save button). Entries land in the right deck automatically; decks are created on the fly.
3. **Learn** — the app computes due cards daily (SM-2 spaced repetition, three-way self-grading) and reminds you once a day. Study in 5 modes: Flip, Type, Multiple choice, Listening, or Mixed — forward, reverse, or mixed direction.
4. **Track** — streak, reviews per day, words learned this month / year / all-time.

Beyond vocabulary: rich front-back / cloze / image-occlusion cards, Collections of structured notes that materialize into linked decks, Anki `.apkg` import, and export of quiz packages for the companion QuizApp iPad game. Full description: `docs/PRODUCT.md`.

All data lives under one configurable **data location** (Settings → Data location) — the SQLite database (source of truth), the `media/` store, and an auto-regenerated read-only CSV mirror of every deck under `Glossaries/`. Point it at a synced folder to keep everything portable.

## Default hotkeys (rebindable in Settings)

| Keys | Action |
|---|---|
| <kbd>⌃⌘T</kbd> | Open popup (with selection pre-translated) / close without saving |
| <kbd>⌃⌘S</kbd> | Save selected entries and close popup |

## First run

1. Open the .dmg, drag VocApp to Applications, launch it.
2. Grant **Accessibility** permission (Settings tab → Grant…, or the banner in the popup) — required for reading the current selection. Without it the popup still works, you just type words manually.
3. Enable **Start at login** in Settings so the app is always a hotkey away.

> Builds are signed with a stable local identity ("VocApp Dev"), so the Accessibility grant **survives updates**. If it ever goes stale anyway, note that the System Settings on/off toggle is unreliable — run `tccutil reset Accessibility com.dvoronov.vocapp` and re-grant. Details: `docs/build-and-signing.md`.

## Development

Tauri v2 (Rust) + React + TypeScript. See `docs/PRODUCT.md` for what the app does and `docs/ARCHITECTURE.md` for how it's built.

```bash
npm install
npm run tauri dev     # run in dev mode
npm run tauri build   # produce .app + .dmg (src-tauri/target/release/bundle/)
cargo test --lib      # Rust unit tests (from src-tauri/)
```

Data sources: Google Translate's free endpoint (primary — translation, definitions, synonyms, examples), freedictionaryapi.com (IPA transcription, all languages) with dictionaryapi.dev as an English fallback, Datamuse and Wiktionary REST (synonym/definition fallbacks), MyMemory (last-resort translation). Enrichment runs off the critical path, so translations appear instantly and IPA/extras fill in as they arrive; all lookups are cached locally in SQLite. Details: `docs/modules/translation-process.md`.

## Author & license

Built by [Daniil Voronov](https://github.com/dd-voronov). Released under the [MIT License](LICENSE) — free to use, modify, and distribute.
