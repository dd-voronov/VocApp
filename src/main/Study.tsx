import { useCallback, useEffect, useRef, useState } from 'react';
import * as api from '../api';
import type { Card, ClozeContent, DeckKind, Direction, FrontBackContent, Glossary, Grade, ImageContent, StudyMode } from '../types';
import { DECK_KIND_LABELS } from '../types';
import RichHtml from '../components/RichHtml';
import { OcclusionView } from '../components/ImageOcclusion';
import { CardEditorModal } from './Glossaries';
import { mediaUrl, preloadMediaHtml, stripHtml } from '../media';

const RICH_KINDS: DeckKind[] = ['frontback', 'cloze', 'image'];
const CATEGORIES: DeckKind[] = ['translation', 'explanation', 'frontback', 'cloze', 'image'];
// Deck kinds that expose a forward/reverse Direction control.
const DIRECTION_KINDS: DeckKind[] = ['translation', 'explanation', 'frontback'];

const MODE_META: Record<StudyMode, { label: string; hint: string }> = {
  mixed: { label: 'Mixed', hint: 'rotates all available modes' },
  flip: { label: 'Flip', hint: 'see it, recall it, self-grade' },
  type: { label: 'Type', hint: 'type the answer, auto-checked' },
  choice: { label: 'Multiple choice', hint: 'pick 1 of 4 (decks with 8+ cards)' },
  listening: { label: 'Listening', hint: 'hear it, recall it, self-grade' },
};

/// Which study modes each deck kind offers. Front-Back adds Listening (spoken
/// front/back, self-graded); Cloze/Image stay flip-only; translation and
/// explanation get the full set.
function availableModesFor(kind: DeckKind): StudyMode[] {
  if (kind === 'cloze' || kind === 'image') return ['flip'];
  if (kind === 'frontback') return ['mixed', 'flip', 'listening'];
  return ['mixed', 'flip', 'type', 'choice', 'listening'];
}

interface StudyCfg {
  decks: 'all' | number[];
  mode: StudyMode;
  direction: Direction;
}

/// First-run defaults per deck kind (persisted config overrides these later).
function defaultCfg(kind: DeckKind): StudyCfg {
  switch (kind) {
    case 'explanation':
      return { decks: 'all', mode: 'mixed', direction: 'reverse' };
    case 'frontback':
      return { decks: 'all', mode: 'flip', direction: 'forward' };
    case 'cloze':
    case 'image':
      return { decks: 'all', mode: 'flip', direction: 'forward' };
    default:
      return { decks: 'all', mode: 'mixed', direction: 'mixed' };
  }
}

// ---------- helpers ----------

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[.,!?;:"“”'’()[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const pick = <T,>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)];

// ---------- setup screen ----------

export default function Study({
  onLookupTerm,
  autoplay = true,
  autoAdvance = false,
  active = true,
}: {
  onLookupTerm?: (term: string) => void;
  // Live from the sidebar toggles (and the R / A hotkeys) — read fresh so a
  // mid-session toggle takes effect on the very next card.
  autoplay?: boolean;
  autoAdvance?: boolean;
  // Whether the Study tab is the one on screen. Study stays mounted under
  // display:none so a session survives tab switches, so the keyboard handler
  // must go quiet while another tab is showing.
  active?: boolean;
} = {}) {
  const [glossaries, setGlossaries] = useState<Glossary[]>([]);
  const [category, setCategory] = useState<DeckKind>('translation');
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [mode, setMode] = useState<StudyMode>('mixed');
  const [direction, setDirection] = useState<Direction>('mixed');
  const [cap, setCap] = useState(20);
  const [session, setSession] = useState<SessionData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const settingsRef = useRef<Record<string, string>>({});
  const hydratedRef = useRef(false);

  // Read a deck kind's saved config (falling back to its default).
  function readCfg(kind: DeckKind): StudyCfg {
    const raw = settingsRef.current[`study.cfg.${kind}`];
    if (raw) {
      try {
        const p = JSON.parse(raw);
        return {
          decks: p.decks === 'all' || Array.isArray(p.decks) ? p.decks : 'all',
          mode: p.mode ?? defaultCfg(kind).mode,
          direction: p.direction ?? defaultCfg(kind).direction,
        };
      } catch {
        /* fall through to default */
      }
    }
    return defaultCfg(kind);
  }

  // Apply a deck kind's saved config into the setup state.
  function applyCategory(c: DeckKind, gs: Glossary[]) {
    const cfg = readCfg(c);
    const kinds = gs.filter((g) => g.kind === c && !g.paused);
    let ids = cfg.decks === 'all' ? kinds.map((g) => g.id) : cfg.decks.filter((id) => kinds.some((g) => g.id === id));
    if (ids.length === 0) ids = kinds.map((g) => g.id);
    const avail = availableModesFor(c);
    setCategory(c);
    setSelectedIds(new Set(ids));
    setMode(avail.includes(cfg.mode) ? cfg.mode : avail.includes('mixed') ? 'mixed' : 'flip');
    setDirection(DIRECTION_KINDS.includes(c) ? cfg.direction : 'forward');
  }

  useEffect(() => {
    // Study stays mounted (for global keys), so refetch whenever it becomes
    // active — otherwise decks created elsewhere (e.g. from a Collection) or
    // finished sessions leave the list stale.
    if (!active) return;
    Promise.all([api.listGlossaries(), api.getSettings()]).then(([gs, s]) => {
      setGlossaries(gs);
      settingsRef.current = s;
      const c = parseInt(s['session_cap'] ?? '20', 10);
      if (!Number.isNaN(c) && c > 0) setCap(Math.min(20, Math.max(5, c)));
      const last = s['study.lastCategory'] as DeckKind;
      applyCategory(CATEGORIES.includes(last) ? last : 'translation', gs);
      hydratedRef.current = true;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, active]); // re-fetch after a session ends or when reopened

  // Persist the active deck kind's config whenever its settings change.
  useEffect(() => {
    if (!hydratedRef.current) return;
    const allIds = glossaries.filter((g) => g.kind === category && !g.paused).map((g) => g.id);
    const isAll = allIds.length > 0 && allIds.every((id) => selectedIds.has(id)) && selectedIds.size === allIds.length;
    const cfg: StudyCfg = { decks: isAll ? 'all' : [...selectedIds].sort((a, b) => a - b), mode, direction };
    const json = JSON.stringify(cfg);
    if (settingsRef.current[`study.cfg.${category}`] === json) return;
    settingsRef.current[`study.cfg.${category}`] = json;
    api.setSetting(`study.cfg.${category}`, json).catch(() => {});
  }, [category, mode, direction, selectedIds, glossaries]);

  const inCategory = glossaries.filter((g) => g.kind === category && !g.paused);

  function switchCategory(c: DeckKind) {
    setError(null);
    settingsRef.current['study.lastCategory'] = c;
    api.setSetting('study.lastCategory', c).catch(() => {});
    applyCategory(c, glossaries);
  }

  const selected = inCategory.filter((g) => selectedIds.has(g.id));
  const dueTotal = selected.reduce((n, g) => n + g.due_cards, 0);
  const totalCards = selected.reduce((n, g) => n + g.total_cards, 0);

  const modes: { id: StudyMode; label: string; hint: string; enabled: boolean }[] = availableModesFor(category).map(
    (id) => ({
      id,
      label: MODE_META[id].label,
      hint: MODE_META[id].hint,
      enabled: id === 'choice' ? selected.some((g) => g.total_cards >= 8) : true,
    })
  );

  async function start(practice = false) {
    setError(null);
    const ids = [...selectedIds];
    if (ids.length === 0) { setError('Select at least one glossary'); return; }
    try {
      const due = practice ? await api.getPracticeCards(ids, cap) : await api.getDueCards(ids, cap);
      if (due.length === 0) { setError('These glossaries have no cards yet.'); return; }
      // Pools for multiple-choice distractors.
      const pools = new Map<number, Card[]>();
      for (const id of ids) pools.set(id, await api.listCards(id));
      const sessionId = await api.startSession(mode, direction, due.length);
      setSession({
        sessionId,
        queue: shuffle(due),
        pools,
        glossaries: new Map(glossaries.map((g) => [g.id, g])),
        mode,
        direction,
      });
    } catch (e) {
      setError(String(e));
    }
  }

  if (session) {
    return (
      <Runner
        data={session}
        autoplay={autoplay}
        autoAdvance={autoAdvance}
        active={active}
        onExit={() => setSession(null)}
        onLookupTerm={onLookupTerm}
      />
    );
  }

  return (
    <div className="page">
      <div className="page-header"><h2>Study</h2></div>

      <section className="setup-section">
        <h4>Type</h4>
        <div className="chips">
          {CATEGORIES.map((c) => {
            // Total due cards across every deck of this type (not deck count).
            const count = glossaries
              .filter((g) => g.kind === c && !g.paused)
              .reduce((n, g) => n + g.due_cards, 0);
            return (
              <button
                key={c}
                className={`chip ${category === c ? 'active' : ''}`}
                onClick={() => switchCategory(c)}
              >
                {DECK_KIND_LABELS[c]}{count > 0 ? ` · ${count}` : ''}
              </button>
            );
          })}
        </div>
      </section>

      <section className="setup-section">
        <h4>Decks</h4>
        {inCategory.length === 0 && (
          <div className="settings-hint">No {DECK_KIND_LABELS[category]} decks yet.</div>
        )}
        <div className="chips">
          {inCategory.length > 1 && (
            <button
              className={`chip ${selectedIds.size === inCategory.length ? 'active' : ''}`}
              onClick={() => setSelectedIds(new Set(inCategory.map((g) => g.id)))}
            >All</button>
          )}
          {inCategory.map((g) => (
            <button
              key={g.id}
              className={`chip ${selectedIds.has(g.id) ? 'active' : ''}`}
              onClick={() => {
                const next = new Set(selectedIds);
                if (next.has(g.id) && next.size === inCategory.length && inCategory.length > 1) {
                  // Clicking a chip while "all" are selected scopes to just it.
                  setSelectedIds(new Set([g.id]));
                  return;
                }
                if (next.has(g.id)) next.delete(g.id); else next.add(g.id);
                setSelectedIds(next);
              }}
            >
              {g.name}{g.due_cards > 0 ? ` · ${g.due_cards}` : ''}
            </button>
          ))}
        </div>
      </section>

      <section className="setup-section">
        <h4>Mode</h4>
        <div className="mode-grid">
          {modes.map((m) => (
            <button
              key={m.id}
              disabled={!m.enabled}
              className={`mode-card ${mode === m.id ? 'active' : ''}`}
              onClick={() => setMode(m.id)}
            >
              <div className="mode-name">{m.label}</div>
              <div className="mode-hint">{m.hint}</div>
            </button>
          ))}
        </div>
      </section>

      {DIRECTION_KINDS.includes(category) && (
        <section className="setup-section">
          <h4>Direction</h4>
          <div className="chips">
            {(['forward', 'reverse', 'mixed'] as Direction[]).map((d) => {
              const labels =
                category === 'explanation'
                  ? { forward: 'Forward (term → definition)', reverse: 'Reverse (definition → term)' }
                  : category === 'frontback'
                  ? { forward: 'Forward (front → back)', reverse: 'Reverse (back → front)' }
                  : { forward: 'Forward (term → translation)', reverse: 'Reverse (translation → term)' };
              return (
                <button key={d} className={`chip ${direction === d ? 'active' : ''}`} onClick={() => setDirection(d)}>
                  {d === 'mixed' ? 'Mixed' : labels[d]}
                </button>
              );
            })}
          </div>
        </section>
      )}

      {error && <div className="lookup-error">{error}</div>}

      <div className="start-row">
        <div className="start-controls">
          {dueTotal > 0 ? (
            <button className="primary-btn big" onClick={() => start()} disabled={selected.length === 0}>
              Start — {Math.min(dueTotal, cap)} of {dueTotal} due
            </button>
          ) : (
            <button
              className="primary-btn big"
              onClick={() => start(true)}
              disabled={selected.length === 0 || totalCards === 0}
            >
              Practice — {Math.min(totalCards, cap)} least-recently reviewed
            </button>
          )}
          <label className="cap-slider" title="How many cards this session — remembered for next time">
            <span className="cap-slider-label">Cards: <strong>{cap}</strong></span>
            <input
              type="range"
              min={5}
              max={20}
              step={1}
              value={cap}
              onChange={(e) => {
                const v = parseInt(e.target.value, 10);
                setCap(v);
                api.setSetting('session_cap', String(v)).catch(() => {});
              }}
            />
          </label>
        </div>
        {dueTotal === 0 && (
          <p className="settings-hint">
            Nothing is due — you're all caught up 🎉 A practice run takes the cards you haven't
            seen the longest and grades them on the normal schedule.
          </p>
        )}
      </div>

      <p className="settings-hint srs-hint">
        Scheduling: wrong → again in 10 minutes (new cards) or tomorrow (review cards, interval
        restarts) · hardly knew → interval kept as-is · correct → 1 day → 3 days → interval ×
        ease (≈2.5, adapts to your answers) · a card counts as learned at a 21-day interval.
      </p>
    </div>
  );
}

// ---------- session runner ----------

interface SessionData {
  sessionId: number;
  queue: Card[];
  pools: Map<number, Card[]>;
  glossaries: Map<number, Glossary>;
  mode: StudyMode;
  direction: Direction;
}

type CardMode = 'flip' | 'type' | 'choice' | 'listening';

type RichPayload =
  | { kind: 'frontback'; fb: FrontBackContent }
  | { kind: 'cloze'; cloze: ClozeContent }
  | { kind: 'image'; img: ImageContent };

interface Challenge {
  card: Card;
  mode: CardMode;
  direction: 'forward' | 'reverse';
  prompt: string;
  promptLang: string;
  answers: string[]; // acceptable typed answers
  display: string; // canonical answer shown on reveal
  options?: string[]; // choice mode
  rich?: RichPayload; // frontback / cloze / image cards
  speak?: string; // text read aloud in listening mode (defaults to card.term)
  selfGrade?: boolean; // listening for explanation/frontback: reveal + self-grade, no typing
}

/// De-dupe a choice-option list: two pool entries can share a value, which would
/// collide on React's `key={opt}` and highlight both as correct. Order-preserving.
function distinct(arr: string[]): string[] {
  const seen = new Set<string>();
  return arr.filter((x) => (seen.has(x) ? false : (seen.add(x), true)));
}

/// Warm the next card's media while the current one is on screen, so its
/// images are fetched and decoded before the card is shown. Fire-and-forget.
function preloadCardMedia(data: SessionData, card: Card) {
  const g = data.glossaries.get(card.glossary_id);
  if (!g || !RICH_KINDS.includes(g.kind)) return;
  try {
    const c = JSON.parse(card.content ?? '{}');
    if (g.kind === 'image') {
      if (c.image) mediaUrl(c.image).then((u) => { new Image().src = u; }).catch(() => {});
      return;
    }
    for (const html of [c.front, c.back, c.text, c.context]) {
      if (typeof html === 'string' && html) preloadMediaHtml(html).catch(() => {});
    }
  } catch {
    /* corrupt content — nothing to preload */
  }
}

/// `fixed` reuses an existing challenge's mode/direction — used when rebuilding
/// after an in-session edit so the card doesn't jump to a different mode.
function buildChallenge(
  data: SessionData,
  card: Card,
  fixed?: { mode: CardMode; direction: 'forward' | 'reverse' }
): Challenge {
  const g = data.glossaries.get(card.glossary_id);
  const isExplanation = g?.kind === 'explanation';
  const pool = (data.pools.get(card.glossary_id) ?? []).filter((c) => c.id !== card.id);

  // Rich kinds. Front-Back supports direction (front↔back) and listening
  // (self-graded, spoken prompt); Cloze/Image stay flip / forward.
  if (g && RICH_KINDS.includes(g.kind)) {
    let rich: RichPayload | undefined;
    try {
      const c = JSON.parse(card.content ?? '{}');
      rich =
        g.kind === 'frontback'
          ? { kind: 'frontback', fb: c as FrontBackContent }
          : g.kind === 'cloze'
          ? { kind: 'cloze', cloze: c as ClozeContent }
          : { kind: 'image', img: c as ImageContent };
    } catch {
      // Corrupt content JSON: show a readable notice (and let the user Edit)
      // instead of a silently blank card that can never be answered.
      rich = { kind: 'frontback', fb: { front: '⚠️ This card’s content could not be read. Edit it to fix.', back: '' } };
    }
    const richAvailable: CardMode[] = g.kind === 'frontback' ? ['flip', 'listening'] : ['flip'];
    const mode: CardMode = fixed
      ? richAvailable.includes(fixed.mode) ? fixed.mode : 'flip'
      : data.mode === 'mixed' ? pick(richAvailable) : richAvailable.includes(data.mode as CardMode) ? (data.mode as CardMode) : 'flip';
    const direction: 'forward' | 'reverse' =
      g.kind === 'frontback'
        ? fixed
          ? fixed.direction
          : data.direction === 'mixed' ? pick(['forward', 'reverse'] as const) : data.direction
        : 'forward';
    // For front-back listening, speak the stripped text of the prompt side.
    const fb = rich?.kind === 'frontback' ? rich.fb : undefined;
    const speakSide = fb ? (direction === 'forward' ? fb.front : fb.back) : '';
    return {
      card,
      mode,
      direction,
      prompt: card.term,
      promptLang: g.source_lang || 'en',
      answers: [],
      display: card.definition ?? '',
      rich,
      speak: stripHtml(speakSide ?? ''),
      selfGrade: mode === 'listening',
    };
  }

  // Available modes for this card.
  const available: CardMode[] = ['flip'];
  if (isExplanation) {
    if (card.definition) {
      available.push('type');
      available.push('listening');
      if (pool.length >= 7) available.push('choice');
    }
  } else {
    if (card.translations.length > 0) {
      available.push('type');
      available.push('listening');
      if (pool.length >= 7) available.push('choice');
    }
  }
  const mode: CardMode = fixed
    ? available.includes(fixed.mode) ? fixed.mode : 'flip'
    : data.mode === 'mixed' ? pick(available) : available.includes(data.mode as CardMode) ? (data.mode as CardMode) : 'flip';

  let direction: 'forward' | 'reverse' = fixed
    ? fixed.direction
    : data.direction === 'mixed' ? pick(['forward', 'reverse'] as const) : data.direction;
  // Translation listening is always forward (hear the term → type its translation).
  if (mode === 'listening' && !isExplanation) direction = 'forward';

  const src = g?.source_lang ?? 'en';
  const tgt = g?.target_lang ?? 'en';

  if (isExplanation) {
    // Direction picks the prompt side: forward = term → definition, reverse =
    // definition → term.
    const forward = direction === 'forward';
    const promptText = forward ? card.term : card.definition ?? '';
    const answerText = forward ? card.definition ?? '' : card.term;
    if (mode === 'listening') {
      return {
        card, mode, direction,
        prompt: promptText, promptLang: src,
        answers: [], display: answerText,
        speak: promptText, selfGrade: true,
      };
    }
    if (mode === 'flip') {
      return {
        card, mode, direction,
        prompt: promptText, promptLang: src,
        answers: [answerText], display: answerText,
      };
    }
    // type / choice — build distractors from the answer side across the pool.
    const answerPool = forward
      ? pool.map((c) => c.definition ?? '').filter(Boolean)
      : pool.map((c) => c.term).filter((t) => t !== card.term);
    const distract = distinct(shuffle(answerPool.filter((t) => t && t !== answerText))).slice(0, 3);
    const options = mode === 'choice' ? shuffle(distinct([answerText, ...distract])) : undefined;
    return {
      card, mode, direction,
      prompt: promptText, promptLang: src,
      answers: [answerText], display: answerText, options,
    };
  }

  // Translation cards.
  if (direction === 'forward') {
    const distractors = distinct(shuffle(
      pool.map((c) => c.translations[0]).filter((t): t is string => !!t && !card.translations.includes(t))
    )).slice(0, 3);
    return {
      card, mode, direction,
      prompt: card.term, promptLang: src,
      answers: card.translations,
      display: card.translations.join(', '),
      speak: card.term,
      options: mode === 'choice' ? shuffle(distinct([card.translations[0], ...distractors])) : undefined,
    };
  } else {
    const promptTranslation = pick(card.translations.length ? card.translations : ['']);
    const distractors = distinct(shuffle(pool.map((c) => c.term).filter((t) => t !== card.term))).slice(0, 3);
    return {
      card, mode, direction,
      prompt: promptTranslation, promptLang: tgt,
      answers: [card.term],
      display: card.term,
      options: mode === 'choice' ? shuffle(distinct([card.term, ...distractors])) : undefined,
    };
  }
}

function Runner({
  data,
  autoplay,
  autoAdvance,
  active,
  onExit,
  onLookupTerm,
}: {
  data: SessionData;
  autoplay: boolean;
  autoAdvance: boolean;
  active: boolean;
  onExit: () => void;
  onLookupTerm?: (term: string) => void;
}) {
  const [queue, setQueue] = useState<Card[]>(data.queue);
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [phase, setPhase] = useState<'ask' | 'correct' | 'wrong' | 'done'>('ask');
  const [typed, setTyped] = useState('');
  const [chosen, setChosen] = useState<string | null>(null);
  // Reveal (question → answer) is lifted here so the global keyboard handler can
  // drive Show answer / grade for every flip-style card from one place.
  const [revealed, setRevealed] = useState(false);
  const [editing, setEditing] = useState<Card | null>(null);
  const gradedRef = useRef<Map<number, boolean>>(new Map()); // card id → first-answer correct
  const totalRef = useRef(data.queue.length);
  const inputRef = useRef<HTMLInputElement>(null);
  // When the current answer was graded — used to stop the same (held/repeated)
  // Enter that submitted an answer from instantly skipping past its feedback.
  const gradedAtRef = useRef(0);
  // Auto-advance, snapshotted when each card is shown: toggling A mid-card must
  // not strand the card you're looking at (hide its Continue button). The new
  // value takes over from the next card.
  const autoAdvanceRef = useRef(autoAdvance);
  // Pending timers (TTS, focus, auto-advance). Tracked so ending the session
  // mid-card doesn't fire a stray api.speak() or advance() on an unmounted
  // component (setState-after-unmount / audio for a card you already left).
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const schedule = useCallback((fn: () => void, ms: number) => {
    const id = setTimeout(fn, ms);
    timersRef.current.push(id);
  }, []);
  useEffect(() => () => timersRef.current.forEach(clearTimeout), []);

  const advance = useCallback((q: Card[]) => {
    autoAdvanceRef.current = autoAdvance;
    if (q.length === 0) {
      setPhase('done');
      const firstTryCorrect = [...gradedRef.current.values()].filter(Boolean).length;
      api.finishSession(data.sessionId, firstTryCorrect);
      setChallenge(null);
      return;
    }
    const ch = buildChallenge(data, q[0]);
    setChallenge(ch);
    setPhase('ask');
    // Reset reveal in the same batch as the new challenge. Leaving it to the
    // [challenge] effect below paints one frame of the NEW card in its
    // revealed state — the answer side flashes before the effect runs.
    setRevealed(false);
    setTyped('');
    setChosen(null);
    if (q[1]) preloadCardMedia(data, q[1]);
    if (ch.mode === 'listening') {
      schedule(() => api.speak(ch.speak ?? ch.card.term, ch.promptLang), 250);
    } else if (autoplay && !ch.rich) {
      // Rich cards skip TTS: their language is unknown and content is HTML.
      schedule(() => api.speak(ch.prompt, ch.promptLang), 250);
    }
    schedule(() => inputRef.current?.focus(), 50);
  }, [data, autoplay, autoAdvance, schedule]);

  // A new challenge always starts hidden (question side only). advance() also
  // resets synchronously; this covers the other challenge swaps (edit,
  // listening→text) where a stale reveal is harmless but still wrong.
  useEffect(() => setRevealed(false), [challenge]);

  useEffect(() => {
    advance(queue);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // In-session edit (fix a typo mid-study without leaving the session): reload
  // the card, refresh the pools it draws distractors from, and rebuild the
  // current challenge in place — keeping its mode/direction so nothing jumps.
  const applyEdit = useCallback(async () => {
    const target = editing;
    setEditing(null);
    if (!target) return;
    try {
      const cards = await api.listCards(target.glossary_id);
      data.pools.set(target.glossary_id, cards);
      const updated = cards.find((c) => c.id === target.id);
      if (!updated) return; // deleted during edit
      setQueue((q) => q.map((c) => (c.id === updated.id ? updated : c)));
      setChallenge((ch) =>
        ch && ch.card.id === updated.id
          ? buildChallenge(data, updated, { mode: ch.mode, direction: ch.direction })
          : ch
      );
    } catch {
      /* leave the session untouched on failure */
    }
  }, [editing, data]);

  const submit = useCallback(
    async (grade: Grade) => {
      if (!challenge || phase !== 'ask') return;
      const card = challenge.card;
      // SRS: only the first answer in the session counts. 'hard' counts as
      // correct — the answer was recalled, just with effort.
      if (!gradedRef.current.has(card.id)) {
        gradedRef.current.set(card.id, grade !== 'again');
        api.gradeCard(card.id, grade, challenge.mode, challenge.direction).catch(() => {});
      }
      gradedAtRef.current = Date.now();
      if (grade !== 'again') {
        setPhase('correct');
        const rest = queue.slice(1);
        setQueue(rest);
        // Auto-advance only when the user opted in — otherwise the card detail
        // stays up until they press Continue / Enter so they can read it.
        if (autoAdvanceRef.current) schedule(() => advance(rest), 1300);
      } else {
        setPhase('wrong');
        // Re-queue at the end until answered correctly once. (The scheduler
        // still won't bring it back until tomorrow for review cards — this
        // repeat is just within the current run, to reinforce the miss.)
        setQueue([...queue.slice(1), card]);
      }
    },
    [challenge, phase, queue, advance, schedule]
  );

  const checkTyped = () => {
    if (!challenge) return;
    const t = normalize(typed);
    if (!t) return;
    submit(challenge.answers.some((a) => normalize(a) === t) ? 'good' : 'again');
  };

  const choose = useCallback(
    (opt: string) => {
      if (!challenge || phase !== 'ask') return;
      setChosen(opt);
      submit(challenge.answers.includes(opt) || challenge.display === opt ? 'good' : 'again');
    },
    [challenge, phase, submit]
  );

  // Listening escape hatch: when the user can't play audio, swap the current
  // listening card for a plain text flip (term shown → self-grade) instead.
  const switchToText = useCallback(() => {
    if (!challenge) return;
    setChallenge(buildChallenge(data, challenge.card, { mode: 'flip', direction: 'forward' }));
    setPhase('ask');
    setTyped('');
    setChosen(null);
  }, [challenge, data]);

  // Full keyboard control of a study session. One window-level handler drives
  // every card kind so the whole runner is operable without the mouse:
  //   · flip / listening (self-grade) / rich: Enter reveals, then Enter = Knew
  //     it, H = Hardly knew, Space = Didn't know.
  //   · multiple choice: 1–4 pick the option (row-major: top-left=1 … bottom-
  //     right=4).
  //   · type / typed-listening: the answer box owns Enter (→ Check); nothing to
  //     do here while asking.
  //   · after grading: Enter = Continue (only when auto-advance is off — the
  //     timer handles it otherwise).
  //   · E = edit the current card (any phase).
  // Guards: never while the edit modal is open (it owns the keyboard), never
  // while typing in a field, and ignore auto-repeat + a 400ms post-grade window
  // so a held Enter can't skip its own feedback.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!active || editing) return;
      if (!challenge || phase === 'done') return;
      const el = document.activeElement as HTMLElement | null;
      const typing = !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);

      // Edit (E) — works in any phase, but not while typing an answer.
      if (!typing && (e.key === 'e' || e.key === 'E')) {
        e.preventDefault();
        setEditing(challenge.card);
        return;
      }

      // While an answer box has focus it owns Enter (→ Check); the shortcuts
      // below (Continue / choice numbers / flip grade) never fire mid-typing.
      if (typing) return;

      // After an answer: Enter continues to the next card.
      const graded = phase === 'wrong' || (phase === 'correct' && !autoAdvanceRef.current);
      if (graded) {
        if (e.key === 'Enter' && !e.repeat && Date.now() - gradedAtRef.current >= 400) {
          e.preventDefault();
          advance(queue);
        }
        return;
      }
      if (phase !== 'ask') return;

      // Multiple choice: number keys select an option.
      if (challenge.mode === 'choice' && challenge.options) {
        const n = parseInt(e.key, 10);
        if (n >= 1 && n <= challenge.options.length) {
          e.preventDefault();
          choose(challenge.options[n - 1]);
        }
        return;
      }

      // Flip-style cards (flip / self-grade listening / rich): reveal, then grade.
      const flipStyle = !!challenge.rich || challenge.mode === 'flip' || (challenge.mode === 'listening' && challenge.selfGrade);
      if (flipStyle) {
        if (!revealed) {
          if (e.key === 'Enter' && !e.repeat) { e.preventDefault(); setRevealed(true); }
          return;
        }
        if (e.key === 'Enter' && !e.repeat) { e.preventDefault(); submit('good'); }
        else if ((e.key === 'h' || e.key === 'H') && !e.repeat) { e.preventDefault(); submit('hard'); }
        else if ((e.key === ' ' || e.code === 'Space') && !e.repeat) { e.preventDefault(); submit('again'); }
      }
      // type / typed-listening: the input's own onKeyDown handles Enter.
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [challenge, phase, revealed, queue, advance, submit, choose, editing, active]);

  if (phase === 'done') {
    const firstTry = [...gradedRef.current.values()].filter(Boolean).length;
    return (
      <div className="page session-done">
        <h2>Session complete 🎉</h2>
        <p className="done-score">{firstTry} / {totalRef.current} correct on first try</p>
        <button className="primary-btn big" onClick={onExit}>Back to study</button>
      </div>
    );
  }

  if (!challenge) return null;

  const remaining = queue.length;
  const progress = totalRef.current === 0 ? 0 : ((totalRef.current - remaining) / totalRef.current) * 100;
  // Explanation cards already show their definition as the answer, so the
  // full-card detail skips it to avoid repeating it.
  const showDef = data.glossaries.get(challenge.card.glossary_id)?.kind !== 'explanation';

  return (
    <div className="page runner">
      <div className="runner-top">
        <button className="link-btn" onClick={onExit}>✕ End session</button>
        <div className="progress-track"><div className="progress-fill" style={{ width: `${progress}%` }} /></div>
        <span className="count-label">{remaining} left</span>
      </div>

      <div className={`card-stage ${phase}`}>
        <div className="mode-tag">{challenge.rich ? challenge.rich.kind : challenge.mode}{challenge.direction === 'reverse' ? ' · reverse' : ''}</div>

        {challenge.rich ? (
          <RichFlip challenge={challenge} phase={phase} revealed={revealed} onReveal={() => setRevealed(true)} onGrade={submit} onEdit={() => setEditing(challenge.card)} />
        ) : challenge.mode === 'listening' && challenge.selfGrade ? (
          <ListenSelfGrade challenge={challenge} phase={phase} revealed={revealed} onReveal={() => setRevealed(true)} showDefinition={showDef} onGrade={submit} onEdit={() => setEditing(challenge.card)} onLookupTerm={onLookupTerm} />
        ) : challenge.mode === 'listening' ? (
          <div className="prompt listening">
            <button className="speak-btn big" onClick={() => api.speak(challenge.speak ?? challenge.card.term, challenge.promptLang)}>🔊</button>
            <div className="listen-hint">Listen and type the translation</div>
            {phase === 'ask' && (
              <button className="link-btn" onClick={switchToText}>🙈 Can't listen — show as text</button>
            )}
          </div>
        ) : (
          <div className="prompt">
            <button className="speak-btn" onClick={() => api.speak(challenge.prompt, challenge.promptLang)}>🔊</button>
            <span className="prompt-text">{challenge.prompt}</span>
            {challenge.mode === 'flip' && challenge.direction === 'forward' && challenge.card.transcription && (
              <span className="transcription">/{challenge.card.transcription}/</span>
            )}
          </div>
        )}

        {challenge.rich || (challenge.mode === 'listening' && challenge.selfGrade) ? null : challenge.mode === 'flip' ? (
          <FlipControls challenge={challenge} phase={phase} revealed={revealed} onReveal={() => setRevealed(true)} showDefinition={showDef} onGrade={submit} onEdit={() => setEditing(challenge.card)} onLookupTerm={onLookupTerm} />
        ) : challenge.mode === 'choice' ? (
          <div className="options">
            {challenge.options?.map((opt, i) => (
              <button
                key={opt}
                className={`option ${phase !== 'ask' && (challenge.answers.includes(opt) || challenge.display === opt) ? 'right' : ''} ${phase === 'wrong' && chosen === opt ? 'chosen-wrong' : ''}`}
                onClick={() => choose(opt)}
                disabled={phase !== 'ask'}
              >
                <span className="opt-num">{i + 1}</span>
                <span className="opt-text">{opt}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="type-row">
            <input
              ref={inputRef}
              className="type-input"
              placeholder="Your answer…"
              value={typed}
              disabled={phase !== 'ask'}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && checkTyped()}
            />
            {phase === 'ask' && <button className="primary-btn" onClick={checkTyped}>Check <span className="kbd-hint">⏎</span></button>}
          </div>
        )}

        {phase === 'correct' && !challenge.rich && (
          <div className="feedback right-fb">
            <div className="right-fb-line">
              ✓ {challenge.display}
              <button className="link-btn edit-card" onClick={() => setEditing(challenge.card)}>✏️ Edit <span className="kbd-hint">E</span></button>
            </div>
            <CardDetail card={challenge.card} showDefinition={showDef} />
            {!autoAdvanceRef.current && (
              <button className="primary-btn" onClick={() => advance(queue)}>Continue <span className="kbd-hint">⏎</span></button>
            )}
            <CardSynonyms card={challenge.card} onLookupTerm={onLookupTerm} />
          </div>
        )}
        {phase === 'correct' && challenge.rich && !autoAdvanceRef.current && (
          <div className="feedback right-fb">
            <div className="right-fb-line">
              ✓ Correct
              <button className="link-btn edit-card" onClick={() => setEditing(challenge.card)}>✏️ Edit <span className="kbd-hint">E</span></button>
            </div>
            <button className="primary-btn" onClick={() => advance(queue)}>Continue <span className="kbd-hint">⏎</span></button>
          </div>
        )}
        {phase === 'wrong' && !challenge.rich && (
          <div className="feedback wrong-fb">
            <div>✗ Correct answer: <strong>{challenge.display}</strong></div>
            <CardDetail card={challenge.card} showDefinition={showDef} />
            <div className="fb-actions">
              <button className="link-btn edit-card" onClick={() => setEditing(challenge.card)}>✏️ Edit <span className="kbd-hint">E</span></button>
              <button className="primary-btn" onClick={() => advance(queue)}>Continue <span className="kbd-hint">⏎</span></button>
            </div>
            <CardSynonyms card={challenge.card} onLookupTerm={onLookupTerm} />
          </div>
        )}
        {phase === 'wrong' && challenge.rich && (
          <div className="feedback wrong-fb">
            <div>✗ This card comes back later in the session.</div>
            <button className="primary-btn" onClick={() => advance(queue)}>Continue <span className="kbd-hint">⏎</span></button>
          </div>
        )}
      </div>

      {editing && (
        <CardEditorModal
          card={editing}
          glossary={data.glossaries.get(editing.glossary_id)!}
          glossaries={[data.glossaries.get(editing.glossary_id)!]}
          onClose={() => setEditing(null)}
          onChanged={applyEdit}
        />
      )}
    </div>
  );
}

/// A manual read-aloud button for rich card sides (front/back), which have no
/// autoplay. Renders nothing when the side has no speakable text (e.g. an
/// image-only side) so it never shows a dead button.
function SpeakButton({ text, lang }: { text?: string; lang: string }) {
  const t = stripHtml(text ?? '').trim();
  if (!t) return null;
  return (
    <button className="speak-btn" title="Read aloud" onClick={() => api.speak(t, lang)}>🔊</button>
  );
}

/// The self-grade row every flip-style card shares: Didn't know (path
/// restarts) / Hardly knew (schedule held) / Knew it (interval advances).
function GradeButtons({ onGrade, onEdit }: { onGrade: (grade: Grade) => void; onEdit: () => void }) {
  return (
    <div className="flip-grade">
      <button className="danger-btn" onClick={() => onGrade('again')}>Didn't know <span className="kbd-hint">Space</span></button>
      <button className="warn-btn" onClick={() => onGrade('hard')}>Hardly knew <span className="kbd-hint">H</span></button>
      <button className="primary-btn" onClick={() => onGrade('good')}>Knew it <span className="kbd-hint">⏎</span></button>
      <button className="link-btn edit-card" onClick={onEdit}>✏️ Edit <span className="kbd-hint">E</span></button>
    </div>
  );
}

/// Flip stage for the rich kinds: question → reveal → self-grade.
function RichFlip({
  challenge,
  phase,
  revealed,
  onReveal,
  onGrade,
  onEdit,
}: {
  challenge: Challenge;
  phase: string;
  revealed: boolean;
  onReveal: () => void;
  onGrade: (grade: Grade) => void;
  onEdit: () => void;
}) {
  const rich = challenge.rich!;
  // Front-Back honors direction (forward: front→back, reverse: back→front) and
  // listening (prompt side hidden, spoken aloud, self-graded).
  const forward = challenge.direction !== 'reverse';
  const fbPrompt = rich.kind === 'frontback' ? (forward ? rich.fb.front : rich.fb.back) : '';
  const fbAnswer = rich.kind === 'frontback' ? (forward ? rich.fb.back : rich.fb.front) : '';
  const fbListening = challenge.mode === 'listening';
  // Reveal-time supporting detail (Notes-derived cards only).
  const context =
    rich.kind === 'frontback' ? rich.fb.context : rich.kind === 'cloze' ? rich.cloze.context : undefined;

  return (
    <>
      <div className="rich-stage">
        {rich.kind === 'frontback' && (
          <>
            {fbListening && !revealed ? (
              <div className="prompt listening">
                <button className="speak-btn big" onClick={() => api.speak(challenge.speak ?? '', challenge.promptLang)}>🔊</button>
                <div className="listen-hint">Listen and recall the other side</div>
              </div>
            ) : (
              <div className="rich-side">
                <SpeakButton text={fbPrompt} lang={challenge.promptLang} />
                <RichHtml html={fbPrompt ?? ''} className={revealed ? 'front dimmed' : 'front'} />
              </div>
            )}
            {revealed && <hr className="rich-divider" />}
            {revealed && (
              <div className="rich-side">
                <SpeakButton text={fbAnswer} lang={challenge.promptLang} />
                <RichHtml html={fbAnswer ?? ''} className="back" />
              </div>
            )}
          </>
        )}
        {rich.kind === 'cloze' && (
          <RichHtml
            html={rich.cloze.text ?? ''}
            spoilers={revealed ? 'revealed' : 'covered'}
            clozeGroup={rich.cloze.group ?? null}
          />
        )}
        {rich.kind === 'image' && <OcclusionView content={rich.img} revealed={revealed} />}
        {revealed && context && (
          <div className="rich-context">
            <RichHtml html={context} />
          </div>
        )}
      </div>
      {phase === 'ask' &&
        (revealed ? (
          <GradeButtons onGrade={onGrade} onEdit={onEdit} />
        ) : (
          <button className="primary-btn big" onClick={onReveal}>Show answer <span className="kbd-hint">⏎</span></button>
        ))}
    </>
  );
}

/// Listening for explanation cards: hear the prompt side, recall, then reveal
/// the answer and self-grade (no typing — the answer can be a long definition).
function ListenSelfGrade({
  challenge,
  phase,
  revealed,
  onReveal,
  showDefinition,
  onGrade,
  onEdit,
  onLookupTerm,
}: {
  challenge: Challenge;
  phase: string;
  revealed: boolean;
  onReveal: () => void;
  showDefinition: boolean;
  onGrade: (grade: Grade) => void;
  onEdit: () => void;
  onLookupTerm?: (term: string) => void;
}) {
  if (phase !== 'ask') return null;
  return (
    <div className="prompt listening">
      <button className="speak-btn big" onClick={() => api.speak(challenge.speak ?? challenge.card.term, challenge.promptLang)}>🔊</button>
      <div className="listen-hint">Listen and recall the answer</div>
      {revealed ? (
        <div className="flip-reveal">
          <div className="flip-answer">{challenge.display}</div>
          <CardDetail card={challenge.card} showDefinition={showDefinition} />
          <GradeButtons onGrade={onGrade} onEdit={onEdit} />
          <CardSynonyms card={challenge.card} onLookupTerm={onLookupTerm} />
        </div>
      ) : (
        <button className="primary-btn big" onClick={onReveal}>Show answer <span className="kbd-hint">⏎</span></button>
      )}
    </div>
  );
}

function FlipControls({
  challenge,
  phase,
  revealed,
  onReveal,
  showDefinition,
  onGrade,
  onEdit,
  onLookupTerm,
}: {
  challenge: Challenge;
  phase: string;
  revealed: boolean;
  onReveal: () => void;
  showDefinition: boolean;
  onGrade: (grade: Grade) => void;
  onEdit: () => void;
  onLookupTerm?: (term: string) => void;
}) {
  if (phase !== 'ask') return null;

  return revealed ? (
    <div className="flip-reveal">
      <div className="flip-answer">{challenge.display}</div>
      <CardDetail card={challenge.card} showDefinition={showDefinition} />
      <GradeButtons onGrade={onGrade} onEdit={onEdit} />
      <CardSynonyms card={challenge.card} onLookupTerm={onLookupTerm} />
    </div>
  ) : (
    <button className="primary-btn big" onClick={onReveal}>Show answer <span className="kbd-hint">⏎</span></button>
  );
}

/// Core card context shown right under the answer: definition, then examples,
/// then notes. Synonyms are deliberately NOT here — they render below the
/// grade buttons via CardSynonyms so the answer/description stay the focus.
function CardDetail({ card, showDefinition }: { card: Card; showDefinition: boolean }) {
  const hasDef = showDefinition && !!card.definition;
  const hasEx = card.examples.length > 0;
  const hasNotes = !!card.notes;
  if (!hasDef && !hasEx && !hasNotes) return null;
  return (
    <div className="card-detail">
      {hasDef && <div className="cd-def">{card.definition}</div>}
      {hasEx && (
        <ul className="cd-examples">
          {card.examples.map((ex, i) => (
            <li key={i}>“{ex}”</li>
          ))}
        </ul>
      )}
      {hasNotes && <div className="cd-notes">{card.notes}</div>}
    </div>
  );
}

/// Synonyms row — least prominent, shown at the very bottom (below the grade
/// buttons). Each chip is clickable → look it up and add it as a new term.
function CardSynonyms({ card, onLookupTerm }: { card: Card; onLookupTerm?: (term: string) => void }) {
  if (card.synonyms.length === 0) return null;
  return (
    <div className="card-synonyms">
      <span className="cd-label">Synonyms</span>
      {card.synonyms.map((s) =>
        onLookupTerm ? (
          <button key={s} className="synonym-chip" onClick={() => onLookupTerm(s)} title="Look up & add">
            {s}
          </button>
        ) : (
          <span key={s} className="synonym-chip static">{s}</span>
        )
      )}
    </div>
  );
}
