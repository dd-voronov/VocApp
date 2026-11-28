# VocApp — product description

A macOS menu-bar app for capturing, translating/explaining, and learning vocabulary with spaced repetition — plus a general flashcard layer (rich cards, collections of structured notes, Anki import) and an export pipeline feeding the separate QuizApp iPad game. Free/open data sources only; fully local.

## Capture popup

- **⌃⌘T** toggles the popup with the current text selection pre-translated (works desktop-wide via the Accessibility API, with a synthetic-⌘C clipboard fallback). Nothing selected → empty input. Pressed while open → closes without saving.
- Shows term, transcription, 🔊 TTS, translations grouped by part of speech with checkboxes, definition, synonyms, examples. English words get definition + Ru translation side by side; the Definition panel is toggleable.
- The lookup input is only seeded when the capture reads like a vocabulary term — a clipboard/selection that is multi-line, a link, or over ~80 chars opens the popup empty instead. A clipboard image is left alone (the input isn't seeded); paste it directly into a Front/Back or Cloze card, where it renders scaled to fit the editor.
- **⌃⌘S** saves the checked entries and closes; each entry section has a deck picker (filtered by language pair, sticky last-used). **⌃⌘X** swaps the language pair and retranslates back (the first translation becomes the new query).
- Always-on-top; never auto-hides on focus loss — closes only via ⌃⌘T, ⌃⌘S, Save, ✕ or Esc; always opens on the Translate tab. A lookup failure never costs the word — a bare term card can always be saved.
- Hotkeys are rebindable in Settings.

## Main window tabs

**Study · Translate · Decks · Collections · Stats · Settings.** Sidebar toggles: read-aloud during study (R) and auto-advance after correct answers (A).

## Decks & cards

Five deck kinds:

| kind | structure | study modes | in capture popup |
|---|---|---|---|
| translation | term → translations (lang pair) | flip, type, choice, listening, mixed; fwd/rev | yes |
| explanation | term → definition | flip, type, choice, listening, mixed; fwd/rev | yes |
| frontback | rich front → rich back | flip, listening, mixed; fwd/rev | no |
| cloze | rich text with spoiler spans | flip, forward (reveals the card's cloze group) | no |
| image | image + occlusion stickers | flip, forward (Hide-One / Hide-All) | no |

- Card table per deck: search, sort, edit, per-card stats, multi-select with bulk reset/delete, manual creation, and **Move to…** — move or copy the selected cards to another deck of the same kind, carrying their schedule/stats/due date (copy leaves the originals and drops the collection link).
- **Deck-level actions** (deck header): **Pause/Resume** (a paused deck drops out of the due counter and Study/Practice, its schedule frozen) and **Reset deck** — **hard** (every card back to new) or **soft** (only the currently-due cards, which melts an overdue backlog); both re-introduce the affected cards a few per day (see Study), keeping the review-log history.
- **Decks page** has a deck-type multiselect filter and a sort (alphabetical · by type · newest/oldest created · most-recently-added-to); the sort choice persists.
- **Rich text editor** (frontback/cloze/notes): formatting, colors, cloze spoilers (multi-group c1…cN — one card per group), image attach (Finder or paste), mic recording.
- **Image occlusion editor**: draw/move/resize stickers; one card per sticker.

## Study

- A **run** draws due cards (SM-2 scheduling) across the selected decks of one kind, shuffled, capped by the Cards slider (5–20). When nothing is due, **Practice** draws the least-recently-reviewed cards and grades them on the normal schedule. Per-kind setup (decks, mode, direction) is remembered.
- **Grading is three-way** on self-graded cards: **Knew it** (⏎) advances the interval · **Hardly knew** (H) holds interval and ease exactly as-is (counts as correct in stats) · **Didn't know** (Space) resets the interval path. Type and choice modes auto-check (correct/wrong).
- **Scheduling:** correct → 1 day → 3 days → interval × ease (ease starts ≈2.5, +0.03 per correct, −0.2 per miss, clamped 1.3–2.8). Wrong → due again in 10 minutes for new/learning cards, **next day** for review cards (interval ≥ 1 day). A card counts as **learned** at a 21-day interval. Only the first answer per card per run counts toward SRS.
- Missed cards re-queue at the end of the current run until answered correctly once.
- Full keyboard control (reveal/grade/continue/choice numbers); **E** edits the current card in place mid-run (mode/direction preserved). Multiple choice needs 8+ cards in the deck. Listening mode has a "can't listen — show as text" escape hatch.

## Collections & Notes

A structured layer for multi-field content: **Collection** (named attribute schema + cover) → **Notes** (one object per concept, typed values) → derived **Cards**.

- **Attribute types:** Text, Long text, Image, Audio, Number, Link — one attribute is the key/title. Schema is editable after notes exist (text-family type changes are lossless; into/out of media drops values with a double-confirm).
- **Make a deck** from a collection: pick deck type (Front-Back: front+back+context · Cloze: front+context), assign attributes per side (one or more, stacked), preview, create — one card per note. Context attributes render in the card's revealed state only.
- **Linked decks** stay live: adding a note auto-adds cards (flagged new); editing a note updates its cards — SRS resets only if a front/back field changed, never for context-only edits; breaking changes (deleting a used field, deleting the collection) detach the deck so cards and SRS progress survive. Manual Detach exists too.
- Collections import/export as a **portable folder**: `collection.json` + `notes.csv` + `assets/`. Translation/explanation decks are not collections — they keep their own linguistic flow.

## Anki import

**⤓ Import Anki** on the Collections page takes an `.apkg`: cloze note types become a cloze deck (one card per `{{cN}}` group); every other note type becomes one Collection with attribute types inferred (image/audio/number/link/text by content). Media is preserved. Imported cards drip into the due queue a few per day (`import_new_per_day`, default 10, shared with collection decks and deck reset); the daily batches are assigned in **shuffled** order so a source-sorted deck (e.g. flags A→Z) doesn't feed all its A's on day one — only the due dates are shuffled, the card list order is unchanged. First run bootstraps a Python venv (official `anki` package) — slow once, fast after.

## QuizApp export

Collections shaped for the iPad game (front/back faces + name_ru/en/es) show a **Build QuizApp package** button → a `.quizpack.zip` (manifest + items.csv + assets) for AirDrop to QuizApp, the separate SwiftUI iPad app (`Projects/QuizApp/`). Quiz collections are authored with the `create-quiz-collection` skill into `~/Documents/VocApp/Collections/<Name>/` (portable folder format) and brought in via **Import folder**. The package format contract lives in [ARCHITECTURE.md](ARCHITECTURE.md).

## Reminders, stats, settings

- Menu-bar resident (dock icon only while the main window is open), starts at login, tray shows the due counter all day, one daily notification at a configurable time.
- **Stats:** streak, reviews-per-day chart, words learned this month / YTD / all-time.
- **Settings:** rebind hotkeys, definitions toggle, session cap, TTS speaking rate (default 145 wpm), reminder time, autostart, new-cards-per-day drip rate, Accessibility grant status.

## Your data

All live data lives under one **configurable data root** (Settings → Data location; default `~/Library/Application Support/com.dvoronov.vocapp`, relocatable to e.g. a synced folder). It holds the SQLite database (`vocapp.db`, the source of truth), the `media/` store, and a read-only CSV mirror of every deck under `Glossaries/` (regenerated on each change). The pointer to the root and the regenerable Anki venv stay in the default app-data dir. Everything is local — no accounts, no cloud.
