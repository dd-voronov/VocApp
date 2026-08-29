# Lookup providers — research

The pool of providers we could draw on for each type of content a lookup surfaces. What we currently use and how it is wired is in [translation-process](../modules/translation-process.md); this doc is the wider landscape, to decide which providers to promote, add as fallbacks, or evaluate next. All providers are keyless and free unless the table says otherwise.

**Content types** (table rows below): `translation` (plain MT), translation **candidates** (per part-of-speech word choices), **back-translations** (reverse translations, for disambiguation), **IPA** (phonetic transcription), **translit** (romanization of a non-Latin source), **definitions**, **synonyms**, **examples**, **audio** (pronunciation).

## Table 1 — who can supply each content type

`main` = current primary. **Used** = wired in today; **Could be used** = available, not wired.

| Content type | Used (main in bold) | Could be used |
|---|---|---|
| translation | **Google gtx** (main), MyMemory | DeepL, LibreTranslate, Lingva |
| candidates | **Google gtx** | Wiktionary (translations section, parse) |
| back-translations | **Google gtx** | — |
| IPA | **dictionaryapi.dev** | freedictionaryapi.com, freedictionary.dev, Wiktionary REST (parse), Merriam-Webster |
| translit | **Google gtx** | local ICU transliteration |
| definitions | **Google gtx** (main), dictionaryapi.dev, Wiktionary REST | freedictionaryapi.com, Merriam-Webster |
| synonyms | **Google gtx** (main), dictionaryapi.dev, Datamuse | freedictionaryapi.com, Merriam-Webster |
| examples | **Google gtx** (main), dictionaryapi.dev | freedictionaryapi.com, Wiktionary (quotes), Tatoeba |
| audio | — (none) | dictionaryapi.dev, freedictionary.dev, local TTS (`speak`) |

## Table 2 — vendor comparison

Per cell: what the provider offers for that row. `✓` = provides, good; `~` = partial/weaker; `—` = not offered. "en" = English only.

| | Google gtx | dictionaryapi.dev | freedictionaryapi.com | freedictionary.dev | Wiktionary REST | Datamuse | MyMemory | Merriam-Webster |
|---|---|---|---|---|---|---|---|---|
| translation | ✓ strong | — | — | — | — | — | ~ weaker | — |
| candidates | ✓ | — | — | — | ~ parse | — | — | — |
| back-translations | ✓ | — | — | — | — | — | — | — |
| IPA | — | ✓ en | ✓ RP+GA, multi-lang | ✓ | ~ parse | — | — | ✓ authoritative |
| translit | ✓ non-Latin | — | — | — | — | — | — | — |
| definitions | ✓ common words | ✓ en | ✓ multi-lang | ✓ | ✓ en-worded | — | — | ✓ |
| synonyms | ✓ | ✓ en | ✓ | ✓ | ~ | ✓ broad | — | ✓ |
| examples | ✓ | ✓ | ✓ | ✓ | ~ quotes | — | — | ✓ |
| audio | — | ✓ url | — | ✓ | — | — | — | ✓ |
| key required | no | no | no | no | no | no | no | **yes** (free tier) |
| rate limit | undocumented¹ | none published | 1000/hr/IP | none published | ~200/s | 100k/day | ~5k words/day | tiered |
| reliability | high | **low²** | high | not tested here | high | high | high | high |
| languages | 100+ | en | multi (Wiktionary) | en | multi | en | many | en |
| backing | Google MT | community | Wiktionary | community | Wiktionary | word-graph | TM + MT | M-W lexicon |

¹ Tolerates 100+ concurrent; ~150 rapid calls trips an abuse detector returning an HTML block page (not JSON), which clears after a cooldown. Normal app volume never approaches it.

² Single-maintainer hobby project, no status page/SLA. Observed intermittently returning `522` (Cloudflare: origin unreachable) or hanging ~20s on roughly half of requests during degraded periods; flaps per-word (CDN-cached words stay fast).

## Endpoints

- Google gtx — `translate.googleapis.com/translate_a/single?client=gtx&sl=&tl=&dt=t&dt=bd&dt=rm&dt=md&dt=ss&dt=ex&dj=1&q=` (unofficial)
- dictionaryapi.dev — `api.dictionaryapi.dev/api/v2/entries/en/<word>`
- freedictionaryapi.com — `freedictionaryapi.com/api/v1/entries/en/<word>`
- freedictionary.dev — `api.freedictionary.dev/api/v1/entries/en/<word>`
- Wiktionary REST — `en.wiktionary.org/api/rest_v1/page/definition/<word>`
- Datamuse — `api.datamuse.com/words?rel_syn=<word>&max=12`
- MyMemory — `api.mymemory.translated.net/get?q=<text>&langpair=<sl>|<tl>`
- Merriam-Webster — `dictionaryapi.com` (register for key)

## Other translation engines worth evaluating

Not yet tested here; leads for future research if Google gtx ever needs replacing.

- **DeepL API** — highest-quality MT; free tier requires a key, 500k chars/mo.
- **LibreTranslate** — open-source, self-hostable (no rate limit if self-hosted); moderate quality.
- **Lingva Translate** — open-source proxy over Google Translate; sidesteps Google's abuse-blocking by routing through public instances. Same translation quality as gtx.

## Sources

- dictionaryapi.dev: https://dictionaryapi.dev/
- freedictionaryapi.com: https://freedictionaryapi.com/
- freedictionary.dev / listing: https://publicapi.dev/free-dictionary-api
- Datamuse: https://www.datamuse.com/api/
- Wiktionary REST: https://en.wiktionary.org/api/rest_v1/
- MyMemory: https://mymemory.translated.net/doc/spec.php
- Merriam-Webster: https://dictionaryapi.com/
- DeepL API: https://www.deepl.com/pro-api
- LibreTranslate: https://libretranslate.com/
- Lingva Translate: https://github.com/thedaviddelta/lingva-translate
