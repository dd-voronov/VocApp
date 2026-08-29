# Translation / lookup process

How a lookup runs end to end — the flow, and the providers we currently use for it. This doc is the present system. Research on the wider pool of providers we *could* use lives in [providers](../research/providers.md).

Code: `src-tauri/src/lookup.rs` (orchestration), `src/components/LookupPanel.tsx` (frontend), `src-tauri/src/lib.rs` + `selection.rs` (popup + capture).

## 1. Trigger and input

A lookup starts from the capture popup, opened two ways (`lib.rs::open_popup`):

- **Global hotkey (⌃⌘T):** reads the live selection via Accessibility + a synthetic ⌘C (`selection::get_selection_sync`), on a background thread so the window shows instantly.
- **Tray / menu-bar click:** no Accessibility; reads the clipboard directly (`selection::read_clipboard_sync`), skipped if the clipboard holds an image.

Captured text is sent to the webview as a `popup-selection` event. There is **no background clipboard watcher** — a lookup only happens on popup open or manual typing.

## 2. Frontend orchestration (`LookupPanel.tsx`)

On `popup-selection`, the panel seeds the input and calls `doLookup`. Typing also calls `doLookup`, debounced 600ms. `doLookup` invokes the `lookup` Tauri command, then applies **language-flow rules** (auto-detect + translate mode only), each of which may issue a *second* `lookup` call:

- detected ≠ en and target ≠ en → re-run as `detected → en`
- detected = en and target = en → re-run as `en → last non-English target`
- detected = target → re-run as `detected → en`

A `lookupSeq` counter guards against stale results: only the newest in-flight call renders. Explain mode (same-language definitions) and language-picker changes issue their own `lookup` calls.

## 3. The `lookup` command (`lookup.rs::lookup`)

Signature: `lookup(text, source_lang, target_lang) -> LookupResult`. `source_lang` may be `"auto"`.

1. **Cache** (`lookup_cache`, keyed `sl|tl|lowercased-text`). Hit → return immediately. Every success is cached (`db::cache_put`).
2. **Primary — Google gtx** (`fetch_gtx` → `parse_gtx`). One call returns translation, per-PoS candidates + back-translations, transliteration (`src_translit`), and — via `dt` flags — definitions, synonyms, examples. `is_single_word` = ≤ 3 whitespace tokens; it gates all enrichment below.
3. **gtx failure fallback:** MyMemory for a plain translation; Wiktionary for definitions (single word only). If both yield nothing, the whole lookup errors.
4. **Detection override** (auto + single word, detected ∉ {en, es, ru}): retry gtx forcing `es` then `ru`; keep the first interpretation that yields dictionary candidates. Counters Google mislabeling lookalikes (pt/ca/gl for Spanish, uk/bg for Russian).
5. **Explain fallback** (detected = target, no definitions, single word): Wiktionary.
6. **English enrichment** (detected = en, single word) — runs *serially* after a successful gtx:
   - dictionaryapi.dev: overrides transcription with strict IPA; fills definitions/synonyms/examples only where gtx left them empty.
   - Datamuse: synonyms, only if still empty.
   - Wiktionary: definitions, only if still empty.

## 4. Attribute → source resolution

What we surface, and where it comes from today. **Primary** is the first choice; fallbacks fire in order, and only when the higher source returned nothing for that attribute. All enrichment fallbacks apply to **English single words only**.

| Attribute | What it is | Primary | Fallback 1 | Fallback 2 |
|---|---|---|---|---|
| `translation` | Plain MT of the whole input | **Google gtx** | MyMemory | — |
| translation candidates | Per-PoS word choices | **Google gtx** | — | — |
| back-translations | Reverse translations of candidates | **Google gtx** | — | — |
| transcription (IPA) | Phonetic spelling `/həˈloʊ/` | **dictionaryapi.dev** | — | — |
| transliteration | Romanization of non-Latin source | **Google gtx** (`src_translit`) | — | — |
| definitions | Sense glosses | **Google gtx** | dictionaryapi.dev | Wiktionary REST |
| synonyms | Related words | **Google gtx** | dictionaryapi.dev | Datamuse |
| examples | Usage sentences | **Google gtx** | dictionaryapi.dev | — |
| audio | Pronunciation audio | — (not surfaced) | — | — |

Google supplies almost everything in one call; the per-attribute fallbacks rarely fire because Google usually fills common words. The exception is **IPA transcription**, which Google never provides for English (its `src_translit` is romanization, and only for non-Latin scripts) — so IPA comes solely from dictionaryapi.dev, with no fallback today.

**`transcription` conflates two attributes.** The field holds an IPA string for English (from dictionaryapi.dev) but a Latin romanization for non-Latin sources (from Google `src_translit`); for a Latin-script non-English source (e.g. Spanish `hola`) it is empty because neither applies.

## 5. Timeouts and network shape

- Every HTTP call uses one reqwest client with a **fixed 8s per-request timeout** (`client()`).
- Enrichment calls run **serially and synchronously inside `lookup`** — the command does not return until they finish or time out.
- A single user action can produce multiple `lookup` invocations (§2), each of which may make several HTTP calls (§3), so one popup open can fan out to a handful of requests.

## Known limitations

- **Enrichment blocks the result.** Because dictionaryapi.dev is called synchronously with an 8s cap, a degraded upstream stalls the whole popup up to 8s for English words even though the Google translation was ready in ~0.1s.
- **`transcription` conflates IPA and transliteration.** One field means IPA for English, romanization for non-Latin sources, empty for Latin non-English sources.
- **Duplicate requests.** `popup-selection` both seeds the input and calls `doLookup` directly, while seeding the input also triggers the 600ms debounce — firing a second, redundant lookup.
- **No 429/backoff handling.** gtx non-success (including the HTML abuse-block page) is treated as a flat failure into the fallback path; there is no retry or backoff.
- **No cancellation.** Closing the popup does not abort in-flight requests; they run to completion or the 8s timeout.
