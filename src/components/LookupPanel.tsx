import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../api';
import type { Glossary, LookupResult } from '../types';
import { LANGS, langName } from '../types';

const store = {
  get: (k: string, d: string) => localStorage.getItem(k) ?? d,
  set: (k: string, v: string) => localStorage.setItem(k, v),
};

/// Render IPA as-is when it already carries its own delimiters (`/…/` or `[…]`),
/// otherwise wrap it in slashes. Providers are inconsistent about this.
function fmtIpa(ipa: string): string {
  const t = ipa.trim();
  return t.startsWith('/') || t.startsWith('[') ? t : `/${t}/`;
}

/// The popup keeps its content when reopened within this window; after that
/// it opens fresh.
const STATE_TTL_MS = 5 * 60 * 1000;
const MAX_INPUT = 300;

type Mode = 'translate' | 'explain';

interface Props {
  variant: 'popup' | 'embedded';
  onSaved?: (msg: string) => void;
  registerSaveHandler?: (fn: () => void) => void;
  /// External term to look up (e.g. a synonym clicked during Study). Each new
  /// value seeds the input and runs a lookup; pass a fresh value to re-trigger.
  seedTerm?: string | null;
}

export default function LookupPanel({ variant, onSaved, registerSaveHandler, seedTerm }: Props) {
  const [text, setText] = useState('');
  const [sourceLang, setSourceLang] = useState('auto');
  const [targetLang, setTargetLang] = useState(store.get('voc.lastTarget', 'ru'));
  const [mode, setMode] = useState<Mode>('translate');
  const [result, setResult] = useState<LookupResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [glossaries, setGlossaries] = useState<Glossary[]>([]);
  const [checkedTrans, setCheckedTrans] = useState<Set<string>>(new Set());
  const [checkedDefs, setCheckedDefs] = useState<Set<string>>(new Set());
  // User-typed entries; checked via checkedTrans (by text) / checkedDefs (key `c:i`).
  const [customTrans, setCustomTrans] = useState<string[]>([]);
  const [customDefs, setCustomDefs] = useState<string[]>([]);
  const [transEnabled, setTransEnabled] = useState(true);
  const [defEnabled, setDefEnabled] = useState(true);
  const [transGlossary, setTransGlossary] = useState<number | 0>(0);
  const [defGlossary, setDefGlossary] = useState<number | 0>(0);
  const [expandedPos, setExpandedPos] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const lookupSeq = useRef(0);
  const lastActiveRef = useRef(Date.now());
  const typedRef = useRef(false);
  // The last query handed directly to doLookup (selection capture, seed, swap,
  // Enter). The debounce skips a value already looked up so a captured selection
  // fires exactly one lookup; typing a new character changes `text` and no longer
  // matches, so debounced typing still works.
  const lastLookupText = useRef<string>('');

  // Settings toggle: definitions/Explain off → compact translation-only popup.
  const [defsFeature, setDefsFeature] = useState(true);
  const loadSettings = useCallback(() => {
    api.getSettings().then((s) => setDefsFeature(s.show_definitions !== 'false')).catch(() => {});
  }, []);

  const refreshGlossaries = useCallback(() => {
    api.listGlossaries().then(setGlossaries).catch(() => {});
  }, []);

  useEffect(refreshGlossaries, [refreshGlossaries]);
  useEffect(loadSettings, [loadSettings]);

  const doLookup = useCallback(
    async (raw: string, slOverride?: string, tlOverride?: string, modeOverride?: Mode) => {
      const q = raw.trim();
      if (!q) return;
      lastLookupText.current = q;
      const m = modeOverride ?? mode;
      const seq = ++lookupSeq.current;
      setLoading(true);
      setError(null);
      try {
        const sl = slOverride ?? sourceLang;
        // Explain mode = same-language definitions (target mirrors source).
        let tl = m === 'explain' ? (sl === 'auto' ? 'en' : sl) : tlOverride ?? targetLang;
        let r = await api.lookup(q, sl, tl);
        // Flow rules only when auto-detecting in translate mode.
        if (m === 'translate' && sl === 'auto') {
          if (r.detected_lang !== 'en' && tl !== 'en') {
            r = await api.lookup(q, r.detected_lang, 'en');
            tl = 'en';
          } else if (r.detected_lang === 'en' && tl === 'en') {
            const nonEn = store.get('voc.lastNonEnTarget', 'ru');
            r = await api.lookup(q, 'en', nonEn);
            tl = nonEn;
          } else if (r.detected_lang === tl) {
            r = await api.lookup(q, r.detected_lang, 'en');
            tl = 'en';
          }
        }
        if (seq !== lookupSeq.current) return; // superseded by newer input
        if (m === 'translate') setTargetLang(tl);
        setResult(r);
        // Real IPA transcription is fetched off the blocking lookup path (all
        // languages). When it arrives, replace the Google baseline
        // (romanization/empty) — unless a newer lookup has superseded this one.
        api
          .enrichIpa(r.term, r.detected_lang)
          .then((ipa) => {
            if (ipa && seq === lookupSeq.current) {
              setResult((prev) => (prev ? { ...prev, transcription: ipa } : prev));
            }
          })
          .catch(() => {});
        // Definitions / synonyms / examples that Google left empty are filled
        // off the blocking path too (freedictionaryapi.com + English fallbacks).
        // Only ever fill empty attributes — never overwrite Google's.
        const needDefs = r.definitions.length === 0;
        const needSyns = r.synonyms.length === 0;
        const needEx = r.examples.length === 0;
        if (needDefs || needSyns || needEx) {
          api
            .enrichExtras(r.term, r.detected_lang, needDefs, needSyns, needEx)
            .then((extras) => {
              if (seq !== lookupSeq.current) return;
              setResult((prev) =>
                prev
                  ? {
                      ...prev,
                      definitions: prev.definitions.length ? prev.definitions : extras.definitions,
                      synonyms: prev.synonyms.length ? prev.synonyms : extras.synonyms,
                      examples: prev.examples.length ? prev.examples : extras.examples,
                    }
                  : prev
              );
            })
            .catch(() => {});
        }
        setTransEnabled(m === 'translate');
        setDefEnabled(m === 'explain' || r.definitions.length > 0);
        // Defaults: top candidate of the first PoS group (else plain translation).
        const first = r.translations[0]?.candidates[0]?.text ?? (r.translation || null);
        setCheckedTrans(m === 'explain' ? new Set() : new Set(first ? [first] : []));
        const includeDef =
          defsFeature && (m === 'explain' || store.get('voc.includeDef', 'false') === 'true');
        setCheckedDefs(includeDef && r.definitions[0]?.entries[0] ? new Set(['0:0']) : new Set());
        setCustomTrans([]);
        setCustomDefs([]);
        setExpandedPos(new Set());
        setSavedMsg(null);
      } catch (e) {
        if (seq === lookupSeq.current) {
          setResult(null);
          setError(String(e));
        }
      } finally {
        if (seq === lookupSeq.current) setLoading(false);
      }
    },
    [sourceLang, targetLang, mode, defsFeature]
  );

  const doLookupRef = useRef(doLookup);
  useEffect(() => {
    doLookupRef.current = doLookup;
  });

  // Seeded lookup (e.g. a synonym clicked in Study). Fires when the seed value
  // changes; sets the input and runs a fresh translate lookup immediately.
  const seededRef = useRef<string | null>(null);
  useEffect(() => {
    const term = seedTerm?.trim();
    if (!term || seededRef.current === term) return;
    seededRef.current = term;
    setText(term);
    setMode('translate');
    typedRef.current = false;
    lastActiveRef.current = Date.now();
    doLookupRef.current(term, 'auto', undefined, 'translate');
  }, [seedTerm]);

  // Debounced lookup while typing.
  useEffect(() => {
    if (!text.trim()) {
      setResult(null);
      setError(null);
      lastLookupText.current = ''; // clearing the box re-arms the guard, so
      return; // retyping the same word looks up again
    }
    // Value already looked up directly (selection/seed/swap/Enter) — don't
    // re-fire it through the debounce.
    if (text.trim() === lastLookupText.current) return;
    const t = setTimeout(() => doLookup(text), 600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, doLookup]);

  // Sticky glossary defaults, once glossaries and result are known.
  useEffect(() => {
    if (!result) return;
    const pair = `${result.detected_lang}-${result.target_lang}`;
    const candidates = glossaries.filter(
      (g) => g.kind === 'translation' && g.source_lang === result.detected_lang && g.target_lang === result.target_lang
    );
    const sticky = Number(store.get(`voc.gloss.${pair}`, '0'));
    setTransGlossary(candidates.find((g) => g.id === sticky)?.id ?? candidates[0]?.id ?? 0);

    const defCandidates = glossaries.filter(
      (g) => g.kind === 'explanation' && g.source_lang === result.detected_lang
    );
    const stickyDef = Number(store.get(`voc.gloss.expl.${result.detected_lang}`, '0'));
    setDefGlossary(defCandidates.find((g) => g.id === stickyDef)?.id ?? defCandidates[0]?.id ?? 0);
  }, [result, glossaries]);

  const transOptions = useMemo(
    () =>
      result
        ? glossaries.filter(
            (g) =>
              g.kind === 'translation' &&
              g.source_lang === result.detected_lang &&
              g.target_lang === result.target_lang
          )
        : [],
    [glossaries, result]
  );
  const defOptions = useMemo(
    () => (result ? glossaries.filter((g) => g.kind === 'explanation' && g.source_lang === result.detected_lang) : []),
    [glossaries, result]
  );

  async function ensureGlossary(kind: 'translation' | 'explanation'): Promise<number> {
    if (!result) return 0;
    if (kind === 'translation') {
      if (transGlossary) return transGlossary;
      const name = `${langName(result.detected_lang)} → ${langName(result.target_lang)}`;
      const id = await api.createGlossary(name, result.detected_lang, result.target_lang, 'translation');
      refreshGlossaries();
      setTransGlossary(id);
      return id;
    } else {
      if (defGlossary) return defGlossary;
      const name = `${langName(result.detected_lang)} definitions`;
      const id = await api.createGlossary(name, result.detected_lang, result.detected_lang, 'explanation');
      refreshGlossaries();
      setDefGlossary(id);
      return id;
    }
  }

  const save = useCallback(async () => {
    if (!result || saving) return;
    // Master checkboxes gate whole sections regardless of item selection.
    const transChecked = transEnabled ? [...checkedTrans] : [];
    const defsChecked = defsFeature && defEnabled ? [...checkedDefs] : [];
    if (transChecked.length === 0 && defsChecked.length === 0) {
      setError('Nothing selected to save');
      return;
    }
    setSaving(true);
    setError(null);
    lastActiveRef.current = Date.now();
    const messages: string[] = [];
    // Resolve the checked definitions once — used both to enrich the translation
    // card (so it carries a description) and to build the explanation card.
    const selectedDefs = defsChecked
      .map((key) => {
        if (key.startsWith('c:')) {
          const t = customDefs[Number(key.slice(2))];
          return t ? { text: t, example: null } : undefined;
        }
        const [p, e] = key.split(':').map(Number);
        return result.definitions[p]?.entries[e];
      })
      .filter(Boolean);
    const allSynonyms = result.synonyms.flatMap((s) => s.words).slice(0, 8);
    try {
      if (transChecked.length > 0) {
        const gid = await ensureGlossary('translation');
        // Store synonyms + a definition so the translation card is self-contained
        // for Study: the selected definition(s) if any, else the top one found.
        const definition =
          selectedDefs.length > 0
            ? selectedDefs.map((d) => d!.text).join(' • ')
            : result.definitions[0]?.entries[0]?.text ?? null;
        await api.createCard({
          glossary_id: gid,
          term: result.term,
          translations: transChecked,
          definition,
          transcription: result.transcription ?? result.transliteration,
          synonyms: allSynonyms,
          examples: result.examples.slice(0, 2),
          notes: null,
        });
        store.set(`voc.gloss.${result.detected_lang}-${result.target_lang}`, String(gid));
        messages.push('translation');
      }
      if (defsChecked.length > 0) {
        const gid = await ensureGlossary('explanation');
        const defs = selectedDefs;
        await api.createCard({
          glossary_id: gid,
          term: result.term,
          translations: [],
          definition: defs.map((d) => d!.text).join(' • '),
          transcription: result.transcription ?? result.transliteration,
          synonyms: allSynonyms,
          examples: defs.map((d) => d!.example).filter((x): x is string => !!x).slice(0, 2),
          notes: null,
        });
        store.set(`voc.gloss.expl.${result.detected_lang}`, String(gid));
        messages.push('definition');
      }
      if (mode === 'translate') {
        store.set('voc.includeDef', String(defsChecked.length > 0));
        store.set('voc.lastTarget', result.target_lang);
        if (result.target_lang !== 'en') store.set('voc.lastNonEnTarget', result.target_lang);
      }

      const msg = `Saved ${messages.join(' + ')}`;
      if (variant === 'popup') {
        setText('');
        setResult(null);
        setMode('translate');
        await api.hidePopup();
      } else {
        setSavedMsg(msg);
      }
      onSaved?.(msg);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }, [result, saving, checkedTrans, checkedDefs, customDefs, transEnabled, defEnabled, defsFeature, transGlossary, defGlossary, variant, mode, onSaved]);

  // Expose save to the parent (popup hotkey B → save).
  useEffect(() => {
    registerSaveHandler?.(save);
  }, [registerSaveHandler, save]);

  // Popup lifecycle. `popup-open` fires the instant the window shows (no
  // selection yet); `popup-selection` follows when background capture found
  // text in the source app.
  const [axMissing, setAxMissing] = useState(false);
  useEffect(() => {
    if (variant !== 'popup') return;
    let unOpen: (() => void) | undefined;
    let unSel: (() => void) | undefined;
    let unSwap: (() => void) | undefined;
    import('@tauri-apps/api/event').then(({ listen }) => {
      listen<{ ax: boolean }>('popup-open', (e) => {
        refreshGlossaries();
        loadSettings(); // pick up changes made in the main window
        setAxMissing(!e.payload.ax);
        typedRef.current = false;
        const stale = Date.now() - lastActiveRef.current > STATE_TTL_MS;
        lastActiveRef.current = Date.now();
        if (stale) {
          lookupSeq.current++; // cancel anything in flight
          setText('');
          setResult(null);
          setError(null);
          setSavedMsg(null);
          setMode('translate');
          setSourceLang('auto');
          setLoading(false);
        }
        inputRef.current?.focus();
        inputRef.current?.select();
      }).then((u) => (unOpen = u));
      listen<string>('popup-selection', (e) => {
        if (typedRef.current) return; // user already typing — don't clobber
        const sel = (e.payload ?? '').trim().slice(0, MAX_INPUT);
        if (!sel) return;
        setMode('translate');
        setSourceLang('auto');
        setText(sel);
        doLookupRef.current(sel, 'auto', undefined, 'translate');
      }).then((u) => (unSel = u));
      listen('popup-swap', () => swapRef.current()).then((u) => (unSwap = u));
    });
    return () => {
      unOpen?.();
      unSel?.();
      unSwap?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [variant]);

  function toggleSet<T>(set: Set<T>, value: T): Set<T> {
    const next = new Set(set);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    return next;
  }

  function switchMode(m: Mode) {
    if (m === mode || !result) return;
    setMode(m);
    lastActiveRef.current = Date.now();
    if (m === 'explain') {
      const lang = result.detected_lang;
      setSourceLang(lang);
      doLookup(text, lang, lang, 'explain');
    } else {
      doLookup(text, sourceLang, undefined, 'translate');
    }
  }

  // Swap the language pair (hotkey / clicking ⇄). "Detect" resolves to the
  // actual detected language, so Detect→English becomes English→<detected>.
  // The first available translation becomes the new query, so the swapped
  // pair retranslates it back (En→Ru "Hello"→"Привет" swaps to Ru→En with
  // "Привет" in the box). Without a result yet, the typed text swaps as-is.
  function swapLangs() {
    if (mode !== 'translate') return;
    const src = sourceLang === 'auto' ? result?.detected_lang : sourceLang;
    if (!src || src === 'auto' || src === targetLang) return;
    setSourceLang(targetLang);
    setTargetLang(src);
    lastActiveRef.current = Date.now();
    const first =
      [...checkedTrans][0] ??
      result?.translations[0]?.candidates[0]?.text ??
      result?.translation;
    const q = (first || text).trim();
    if (!q) return;
    typedRef.current = false;
    setText(q);
    doLookup(q, targetLang, src);
  }
  const swapRef = useRef(swapLangs);
  useEffect(() => {
    swapRef.current = swapLangs;
  });

  const speakTerm = () => result && api.speak(result.term, result.detected_lang);

  const showTransSection =
    mode === 'translate' && !!result && (result.translations.length > 0 || !!result.translation);
  const showDefSection =
    defsFeature && !!result && (result.definitions.length > 0 || mode === 'explain');
  const dual = showTransSection && showDefSection && !!result && result.definitions.length > 0;

  // The popup window widens when two entry paths show side by side.
  useEffect(() => {
    if (variant !== 'popup') return;
    api.resizePopup(dual ? 900 : 480, 620);
  }, [dual, variant]);

  return (
    <div className={`lookup-panel ${variant} ${dual ? 'dual' : ''}`}>
      {axMissing && variant === 'popup' && (
        <div className="ax-banner">
          <span>Selection capture is off — grant Accessibility so ⌃⌘T picks up highlighted text.</span>
          <button
            onClick={async () => {
              await api.requestAccessibility();
              setAxMissing(await api.checkAccessibility().then((v) => !v));
            }}
          >
            Grant…
          </button>
        </div>
      )}
      <div className="lookup-input-row">
        <input
          ref={inputRef}
          className="lookup-input"
          placeholder="Type a word or phrase…"
          value={text}
          autoFocus
          maxLength={MAX_INPUT}
          autoCorrect="off"
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            typedRef.current = true;
            lastActiveRef.current = Date.now();
            if (mode !== 'translate') setMode('translate');
            setText(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.metaKey) doLookup(text);
            if (e.key === 'Enter' && e.metaKey) save();
          }}
        />
      </div>
      <div className="lang-row">
        <select
          value={sourceLang}
          onChange={(e) => {
            setSourceLang(e.target.value);
            if (text.trim()) doLookup(text, e.target.value);
          }}
        >
          <option value="auto">Detect</option>
          {LANGS.map((l) => (
            <option key={l.code} value={l.code}>{l.name}</option>
          ))}
        </select>
        {result && sourceLang === 'auto' && (
          <span className="detected">{langName(result.detected_lang)}</span>
        )}
        {mode === 'translate' && (
          <>
            <button className="swap" onClick={() => swapLangs()} title="Swap languages (⌃⌘X)">⇄</button>
            <select
              value={targetLang}
              onChange={(e) => {
                setTargetLang(e.target.value);
                if (text.trim()) doLookup(text, sourceLang, e.target.value);
              }}
            >
              {LANGS.map((l) => (
                <option key={l.code} value={l.code}>{l.name}</option>
              ))}
            </select>
          </>
        )}
        {defsFeature && result && result.detected_lang !== 'en' && (
          <div className="mode-switch">
            <button className={mode === 'translate' ? 'active' : ''} onClick={() => switchMode('translate')}>
              Translate
            </button>
            <button className={mode === 'explain' ? 'active' : ''} onClick={() => switchMode('explain')}>
              Explain
            </button>
          </div>
        )}
      </div>

      <div className="lookup-scroll">
        {loading && <div className="lookup-status">Looking up…</div>}
        {error && <div className="lookup-error">{error}</div>}
        {savedMsg && <div className="lookup-saved">{savedMsg} ✓</div>}

        {result && !loading && (
          <div className="lookup-result">
            <div className="term-row">
              <button className="speak-btn" onClick={speakTerm} title="Pronounce">🔊</button>
              <span className="term">{result.term}</span>
              {result.transcription && (
                <span className="transcription">{fmtIpa(result.transcription)}</span>
              )}
              {result.transliteration && result.transliteration !== result.transcription && (
                <span className="translit">· {result.transliteration}</span>
              )}
            </div>

            <div className="entry-sections">
            {/* ---- Translations section ---- */}
            {showTransSection && (
              <section className={`entry-section ${transEnabled ? '' : 'off'}`}>
                <header>
                  <label className="section-master" title="Include this entry in Save">
                    <input
                      type="checkbox"
                      checked={transEnabled}
                      onChange={(e) => setTransEnabled(e.target.checked)}
                    />
                    <h3>Translation → {langName(result.target_lang)}</h3>
                  </label>
                  {transEnabled && (
                    <GlossaryPicker
                      options={transOptions}
                      value={transGlossary}
                      onChange={setTransGlossary}
                      createLabel={`＋ New "${langName(result.detected_lang)} → ${langName(result.target_lang)}"`}
                    />
                  )}
                </header>
                {transEnabled && (
                  <>
                    {result.translations.length === 0 && result.translation && (
                      <label className="candidate">
                        <input
                          type="checkbox"
                          checked={checkedTrans.has(result.translation)}
                          onChange={() => setCheckedTrans(toggleSet(checkedTrans, result.translation))}
                        />
                        <span className="cand-text">{result.translation}</span>
                      </label>
                    )}
                    {result.translations.map((pg) => {
                      const expanded = expandedPos.has(pg.pos);
                      const shown = expanded ? pg.candidates : pg.candidates.slice(0, 3);
                      return (
                        <div key={pg.pos} className="pos-group">
                          <div className="pos-label">{pg.pos}</div>
                          {shown.map((c) => (
                            <label key={c.text} className="candidate">
                              <input
                                type="checkbox"
                                checked={checkedTrans.has(c.text)}
                                onChange={() => setCheckedTrans(toggleSet(checkedTrans, c.text))}
                              />
                              <button
                                className="speak-btn small"
                                onClick={(e) => { e.preventDefault(); api.speak(c.text, result.target_lang); }}
                              >🔊</button>
                              <span className="cand-text">{c.text}</span>
                              {c.back_translations.length > 0 && (
                                <span className="back-trans">{c.back_translations.slice(0, 5).join(', ')}</span>
                              )}
                            </label>
                          ))}
                          {pg.candidates.length > 3 && (
                            <button
                              className="link-btn"
                              onClick={() => setExpandedPos(toggleSet(expandedPos, pg.pos))}
                            >
                              {expanded ? 'less' : `+${pg.candidates.length - 3} more`}
                            </button>
                          )}
                        </div>
                      );
                    })}
                    {customTrans.map((t) => (
                      <label key={`custom-${t}`} className="candidate">
                        <input
                          type="checkbox"
                          checked={checkedTrans.has(t)}
                          onChange={() => setCheckedTrans(toggleSet(checkedTrans, t))}
                        />
                        <span className="cand-text">{t}</span>
                        <span className="back-trans">custom</span>
                      </label>
                    ))}
                    <AddCustom
                      placeholder="Your translation…"
                      onAdd={(v) => {
                        if (customTrans.includes(v)) return;
                        setCustomTrans([...customTrans, v]);
                        setCheckedTrans(new Set([...checkedTrans, v]));
                      }}
                    />
                  </>
                )}
              </section>
            )}

            {/* ---- Definitions section ---- */}
            {showDefSection && (
              <section className={`entry-section ${defEnabled ? '' : 'off'}`}>
                <header>
                  <label className="section-master" title="Include this entry in Save">
                    <input
                      type="checkbox"
                      checked={defEnabled}
                      onChange={(e) => setDefEnabled(e.target.checked)}
                    />
                    <h3>Definition ({langName(result.detected_lang)})</h3>
                  </label>
                  {defEnabled && (
                    <GlossaryPicker
                      options={defOptions}
                      value={defGlossary}
                      onChange={setDefGlossary}
                      createLabel={`＋ New "${langName(result.detected_lang)} definitions"`}
                    />
                  )}
                </header>
                {defEnabled && result.definitions.length === 0 && (
                  <div className="lookup-status">No definitions found for this word.</div>
                )}
                {defEnabled &&
                  result.definitions.map((pd, pi) => (
                    <div key={pi} className="pos-group">
                      <div className="pos-label">{pd.pos}</div>
                      {pd.entries.slice(0, expandedPos.has(`def:${pi}`) ? 99 : 2).map((d, di) => (
                        <label key={di} className="candidate def">
                          <input
                            type="checkbox"
                            checked={checkedDefs.has(`${pi}:${di}`)}
                            onChange={() => setCheckedDefs(toggleSet(checkedDefs, `${pi}:${di}`))}
                          />
                          <span>
                            <span className="cand-text">{d.text}</span>
                            {d.example && <span className="def-example">“{d.example}”</span>}
                          </span>
                        </label>
                      ))}
                      {pd.entries.length > 2 && (
                        <button className="link-btn" onClick={() => setExpandedPos(toggleSet(expandedPos, `def:${pi}`))}>
                          {expandedPos.has(`def:${pi}`) ? 'less' : `+${pd.entries.length - 2} more`}
                        </button>
                      )}
                    </div>
                  ))}
                {defEnabled && (
                  <>
                    {customDefs.map((d, i) => (
                      <label key={`custom-${i}`} className="candidate def">
                        <input
                          type="checkbox"
                          checked={checkedDefs.has(`c:${i}`)}
                          onChange={() => setCheckedDefs(toggleSet(checkedDefs, `c:${i}`))}
                        />
                        <span>
                          <span className="cand-text">{d}</span>
                          <span className="def-example">custom</span>
                        </span>
                      </label>
                    ))}
                    <AddCustom
                      placeholder="Your explanation…"
                      onAdd={(v) => {
                        const i = customDefs.length;
                        setCustomDefs([...customDefs, v]);
                        setCheckedDefs(new Set([...checkedDefs, `c:${i}`]));
                      }}
                    />
                  </>
                )}
              </section>
            )}
            </div>

            {/* ---- Synonyms & examples (context, not saved separately) ---- */}
            {result.synonyms.length > 0 && (
              <section className="context-section">
                <h4>Synonyms</h4>
                <div className="chips">
                  {result.synonyms.flatMap((s) => s.words).slice(0, 14).map((w) => (
                    <button key={w} className="chip" onClick={() => { setText(w); doLookup(w); }}>{w}</button>
                  ))}
                </div>
              </section>
            )}
            {result.examples.length > 0 && (
              <section className="context-section">
                <h4>Examples</h4>
                <ul className="examples">
                  {result.examples.slice(0, 3).map((ex, i) => (
                    <li key={i}>{ex}</li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}

        {!result && !loading && !error && variant === 'popup' && (
          <div className="lookup-empty">
            Select text anywhere and press <kbd>⌃⌘T</kbd>,<br />or type a word above.
          </div>
        )}
      </div>

      {result && !loading && (
        <div className="save-row">
          <button className="save-btn" disabled={saving} onClick={save}>
            {saving ? 'Saving…' : 'Save'}
            <span className="kbd-hint">{variant === 'popup' ? '⌃⌘S' : '⌘⏎'}</span>
          </button>
        </div>
      )}
    </div>
  );
}

/// "+ Add custom" → inline input; Enter commits, Esc/blur-empty cancels.
function AddCustom({ placeholder, onAdd }: { placeholder: string; onAdd: (v: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');

  function commit() {
    const v = value.trim();
    if (v) onAdd(v);
    setValue('');
    setEditing(false);
  }

  if (!editing) {
    return (
      <button className="link-btn add-custom" onClick={() => setEditing(true)}>
        ＋ Add custom
      </button>
    );
  }
  return (
    <input
      className="custom-input"
      autoFocus
      placeholder={placeholder}
      value={value}
      maxLength={200}
      autoCorrect="off"
      autoCapitalize="off"
      autoComplete="off"
      spellCheck={false}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') { setValue(''); setEditing(false); }
      }}
      onBlur={commit}
    />
  );
}

function GlossaryPicker({
  options,
  value,
  onChange,
  createLabel,
}: {
  options: Glossary[];
  value: number;
  onChange: (id: number) => void;
  createLabel: string;
}) {
  return (
    <select className="glossary-picker" value={value} onChange={(e) => onChange(Number(e.target.value))}>
      {options.map((g) => (
        <option key={g.id} value={g.id}>{g.name}</option>
      ))}
      <option value={0}>{options.length ? createLabel : createLabel.replace('＋', '＋ ' )}</option>
    </select>
  );
}
