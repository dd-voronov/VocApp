import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../api';
import type { Card, ClozeContent, DeckKind, DeckLink, FrontBackContent, Glossary, ImageContent } from '../types';
import { DECK_KIND_LABELS, LANGS, langName } from '../types';
import RichTextEditor from '../components/RichTextEditor';
import ImageOcclusionEditor from '../components/ImageOcclusion';
import { serializeHtml, stripHtml } from '../media';

// DB timestamps are RFC3339 (from grading) or "YYYY-MM-DD HH:MM:SS" UTC (SQLite defaults).
function parseDb(iso: string | null): number | null {
  if (!iso) return null;
  let s = iso.includes('T') ? iso : iso.replace(' ', 'T');
  if (!/(?:[zZ]|[+-]\d\d:?\d\d)$/.test(s)) s += 'Z';
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

function relTime(ts: number | null, now = Date.now()): string {
  if (ts === null) return 'never';
  const diff = ts - now;
  const abs = Math.abs(diff);
  const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
  let text: string;
  if (abs < MIN) text = 'now';
  else if (abs < HOUR) text = `${Math.round(abs / MIN)} min`;
  else if (abs < DAY) text = `${Math.round(abs / HOUR)}h`;
  else text = `${Math.round(abs / DAY)}d`;
  if (text === 'now') return 'now';
  return diff >= 0 ? `in ${text}` : `${text} ago`;
}

/// Dot color by schedule position: grey = learned (future due), red = due
/// now/overdue, green→orange gradient as a card approaches its due date.
function dueDot(c: Card): { color: string; label: string } {
  const now = Date.now();
  const due = parseDb(c.due_at);
  if (c.status === 'learned' && due !== null && due > now) {
    return { color: 'var(--ink-3)', label: `learned · due ${relTime(due, now)}` };
  }
  if (due === null || due <= now) {
    return { color: '#e0413f', label: 'due now' };
  }
  const last = parseDb(c.last_reviewed_at) ?? parseDb(c.created_at) ?? now;
  const span = Math.max(1, due - last);
  const p = Math.min(1, Math.max(0, (now - last) / span));
  const hue = 110 - 85 * p; // 110 = fresh green → 25 = nearly-due orange
  return { color: `hsl(${hue} 65% 45%)`, label: `due ${relTime(due, now)}` };
}

/// Shared modal keyboard: Esc cancels, Enter saves. ⌘/Ctrl+Enter saves even
/// from a multi-line field; plain Enter is ignored inside textareas and rich
/// (contenteditable) editors so it can still insert a newline. Tab between
/// fields is the browser's native behaviour.
function useEditorShortcuts(onSave: () => void, onCancel: () => void, enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      } else if (e.key === 'Enter') {
        const el = document.activeElement as HTMLElement | null;
        const multiline = !!el && (el.tagName === 'TEXTAREA' || el.isContentEditable);
        if (e.metaKey || e.ctrlKey || !multiline) {
          e.preventDefault();
          onSave();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onSave, onCancel, enabled]);
}

type DeckSort = 'alpha' | 'type' | 'newest' | 'oldest' | 'new_cards';
const DECK_SORTS: { id: DeckSort; label: string }[] = [
  { id: 'alpha', label: 'Alphabetically' },
  { id: 'type', label: 'By deck type' },
  { id: 'newest', label: 'Newest decks first' },
  { id: 'oldest', label: 'Oldest decks first' },
  { id: 'new_cards', label: 'New cards added' },
];
const KIND_ORDER: DeckKind[] = ['translation', 'explanation', 'frontback', 'cloze', 'image'];

export default function Glossaries() {
  const [glossaries, setGlossaries] = useState<Glossary[]>([]);
  const [selected, setSelected] = useState<Glossary | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [typeFilter, setTypeFilter] = useState<Set<DeckKind>>(new Set());
  const [deckSort, setDeckSort] = useState<DeckSort>(
    () => (localStorage.getItem('voc.deckSort') as DeckSort) || 'alpha',
  );

  const refresh = useCallback(() => {
    api.listGlossaries().then((gs) => {
      setGlossaries(gs);
      setSelected((cur) => (cur ? gs.find((g) => g.id === cur.id) ?? null : null));
    });
  }, []);

  useEffect(refresh, [refresh]);

  // Only offer type-filter options for kinds that actually exist.
  const kindsPresent = useMemo(
    () => KIND_ORDER.filter((k) => glossaries.some((g) => g.kind === k)),
    [glossaries],
  );

  const shownDecks = useMemo(() => {
    const active = typeFilter.size ? typeFilter : new Set(kindsPresent); // empty = all
    const list = glossaries.filter((g) => active.has(g.kind));
    const cmp = (a: Glossary, b: Glossary): number => {
      switch (deckSort) {
        case 'type':
          return KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.name.localeCompare(b.name);
        case 'newest':
          return b.created_at.localeCompare(a.created_at);
        case 'oldest':
          return a.created_at.localeCompare(b.created_at);
        case 'new_cards':
          // Most recently added-to first; decks with no cards sink to the bottom.
          return (b.last_card_added_at ?? '').localeCompare(a.last_card_added_at ?? '');
        default:
          return a.name.localeCompare(b.name);
      }
    };
    return [...list].sort(cmp);
  }, [glossaries, typeFilter, kindsPresent, deckSort]);

  if (selected) {
    return <CardTable glossary={selected} glossaries={glossaries} onBack={() => setSelected(null)} onChanged={refresh} />;
  }

  return (
    <div className="page">
      <div className="page-header">
        <h2>Decks</h2>
        <div className="header-actions">
          <button className="primary-btn" onClick={() => setShowCreate(true)}>＋ New deck</button>
        </div>
      </div>
      {glossaries.length === 0 && (
        <div className="empty-state">
          No decks yet. Create one, or just save a word from the translate popup
          (<kbd>⌃⌘T</kbd>) — a matching deck is created automatically.
        </div>
      )}
      {glossaries.length > 0 && (
        <div className="deck-filters">
          <MultiSelectDropdown
            label="Deck type"
            allLabel="All types"
            options={kindsPresent.map((k) => ({ value: k, label: DECK_KIND_LABELS[k] }))}
            selected={typeFilter}
            onChange={setTypeFilter}
          />
          <select
            className="deck-sort"
            value={deckSort}
            onChange={(e) => {
              const v = e.target.value as DeckSort;
              setDeckSort(v);
              localStorage.setItem('voc.deckSort', v);
            }}
          >
            {DECK_SORTS.map((s) => (
              <option key={s.id} value={s.id}>{s.label}</option>
            ))}
          </select>
        </div>
      )}
      {glossaries.length > 0 && shownDecks.length === 0 && (
        <div className="empty-state">No decks match the current type filter.</div>
      )}
      <div className="glossary-grid">
        {shownDecks.map((g) => (
          <button key={g.id} className="glossary-card" onClick={() => setSelected(g)}>
            <div className="glossary-name">{g.name}</div>
            <div className="glossary-pair">
              {g.kind === 'translation'
                ? `${langName(g.source_lang)} → ${langName(g.target_lang)}`
                : g.kind === 'explanation'
                ? `${langName(g.source_lang)} · definitions`
                : DECK_KIND_LABELS[g.kind]}
            </div>
            <div className="glossary-counts">
              <span>{g.total_cards} cards</span>
              {g.paused ? (
                <span className="paused-badge">⏸ Paused</span>
              ) : (
                g.due_cards > 0 && <span className="due-badge">{g.due_cards} due</span>
              )}
            </div>
            <div className="glossary-status-bar">
              <StatusBar g={g} />
            </div>
          </button>
        ))}
      </div>
      {showCreate && <CreateGlossaryDialog onClose={() => setShowCreate(false)} onCreated={refresh} />}
    </div>
  );
}

/// Compact dropdown with checkboxes for choosing several values at once. Empty
/// selection means "all" (the trigger shows `allLabel`). Closes on outside click.
function MultiSelectDropdown<T extends string>({
  label,
  allLabel,
  options,
  selected,
  onChange,
}: {
  label: string;
  allLabel: string;
  options: { value: T; label: string }[];
  selected: Set<T>;
  onChange: (next: Set<T>) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  const summary =
    selected.size === 0
      ? allLabel
      : selected.size === 1
      ? options.find((o) => selected.has(o.value))?.label ?? `${selected.size}`
      : `${selected.size} selected`;

  function toggle(v: T) {
    const next = new Set(selected);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    onChange(next);
  }

  return (
    <div className="ms-dropdown" ref={ref}>
      <button className="ms-trigger" onClick={() => setOpen((o) => !o)}>
        <span className="ms-label">{label}:</span> {summary}
        <span className="ms-caret">▾</span>
      </button>
      {open && (
        <div className="ms-menu">
          {options.map((o) => (
            <label key={o.value} className="ms-item">
              <input type="checkbox" checked={selected.has(o.value)} onChange={() => toggle(o.value)} />
              <span>{o.label}</span>
            </label>
          ))}
          {selected.size > 0 && (
            <button className="ms-clear" onClick={() => onChange(new Set())}>Clear filter</button>
          )}
        </div>
      )}
    </div>
  );
}

function StatusBar({ g }: { g: Glossary }) {
  if (g.total_cards === 0) return null;
  const pct = (n: number) => `${(n / g.total_cards) * 100}%`;
  return (
    <div className="status-bar" title={`${g.new_cards} new · ${g.learning_cards} learning · ${g.learned_cards} learned`}>
      <span className="seg new" style={{ width: pct(g.new_cards) }} />
      <span className="seg learning" style={{ width: pct(g.learning_cards) }} />
      <span className="seg learned" style={{ width: pct(g.learned_cards) }} />
    </div>
  );
}

function CreateGlossaryDialog({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState('');
  const [kind, setKind] = useState<DeckKind>('translation');
  const [source, setSource] = useState('en');
  const [target, setTarget] = useState('ru');
  const [error, setError] = useState<string | null>(null);

  const hasLangs = kind === 'translation' || kind === 'explanation';
  const defaultName =
    kind === 'translation'
      ? `${langName(source)} → ${langName(target)}`
      : kind === 'explanation'
      ? `${langName(source)} definitions`
      : `New ${DECK_KIND_LABELS[kind]} deck`;

  async function create() {
    const finalName = name.trim() || defaultName;
    try {
      await api.createGlossary(
        finalName,
        hasLangs ? source : '',
        kind === 'translation' ? target : hasLangs ? source : '',
        kind
      );
      onCreated();
      onClose();
    } catch (e) {
      setError(String(e));
    }
  }

  useEditorShortcuts(create, onClose);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>New deck</h3>
        <label className="field">
          <span>Type</span>
          <select value={kind} onChange={(e) => setKind(e.target.value as DeckKind)}>
            <option value="translation">Translation (language pair)</option>
            <option value="explanation">Explanation (definitions in one language)</option>
            <option value="frontback">Front → Back (rich cards)</option>
            <option value="cloze">Cloze (text with spoilers)</option>
            <option value="image">Image (spoiler stickers on a picture)</option>
          </select>
        </label>
        {hasLangs && (
          <label className="field">
            <span>{kind === 'translation' ? 'From' : 'Language'}</span>
            <select value={source} onChange={(e) => setSource(e.target.value)}>
              {LANGS.map((l) => (
                <option key={l.code} value={l.code}>{l.name}</option>
              ))}
            </select>
          </label>
        )}
        {kind === 'translation' && (
          <label className="field">
            <span>To</span>
            <select value={target} onChange={(e) => setTarget(e.target.value)}>
              {LANGS.map((l) => (
                <option key={l.code} value={l.code}>{l.name}</option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          <span>Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder={defaultName} />
        </label>
        {error && <div className="lookup-error">{error}</div>}
        <div className="modal-actions">
          <button onClick={onClose}>Cancel <span className="kbd-hint">Esc</span></button>
          <button className="primary-btn" onClick={create}>Create <span className="kbd-hint">⏎</span></button>
        </div>
      </div>
    </div>
  );
}

// ---------------- card table ----------------

type SortKey = 'created_at' | 'last_reviewed_at' | 'due' | 'term';

/// window.confirm is a silent no-op inside Tauri's WKWebView — destructive
/// actions use this two-click pattern instead (arms for 3s, then reverts).
function ConfirmButton({
  label,
  confirmLabel,
  className = '',
  title,
  disabled,
  onConfirm,
}: {
  label: string;
  confirmLabel: string;
  className?: string;
  title?: string;
  disabled?: boolean;
  onConfirm: () => void;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 3000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <button
      className={armed ? `danger-btn ${className}` : className}
      title={title}
      disabled={disabled}
      onClick={() => {
        if (armed) {
          setArmed(false);
          onConfirm();
        } else {
          setArmed(true);
        }
      }}
    >
      {armed ? confirmLabel : label}
    </button>
  );
}

function CardTable({
  glossary,
  glossaries,
  onBack,
  onChanged,
}: {
  glossary: Glossary;
  glossaries: Glossary[];
  onBack: () => void;
  onChanged: () => void;
}) {
  const [cards, setCards] = useState<Card[]>([]);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortKey>('created_at');
  const [selectedRows, setSelectedRows] = useState<Set<number>>(new Set());
  const [editing, setEditing] = useState<Card | null>(null);
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [newName, setNewName] = useState(glossary.name);
  const [link, setLink] = useState<DeckLink | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);

  const refresh = useCallback(() => {
    api.listCards(glossary.id).then((cs) => {
      setCards(cs);
      // Prune selection to cards that still exist.
      setSelectedRows((sel) => new Set(cs.filter((c) => sel.has(c.id)).map((c) => c.id)));
    });
    api.getDeckLink(glossary.id).then(setLink);
  }, [glossary.id]);

  useEffect(refresh, [refresh]);

  async function detach() {
    const ok = window.confirm(
      `Detach “${glossary.name}” from collection “${link?.collection_name}”?\n\n` +
        'The deck keeps all its cards and SRS progress, but stops syncing — future changes ' +
        'to the collection (edits, new/removed notes) will no longer affect it. This cannot be undone.',
    );
    if (!ok) return;
    await api.detachDeck(glossary.id);
    refresh();
    onChanged();
  }

  function toggleRow(id: number) {
    setSelectedRows((sel) => {
      const next = new Set(sel);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function resetSelected() {
    await api.resetCards([...selectedRows]);
    setSelectedRows(new Set());
    refresh();
    onChanged();
  }

  async function deleteSelected() {
    await api.deleteCards([...selectedRows]);
    setSelectedRows(new Set());
    refresh();
    onChanged();
  }

  async function moveCards(targetId: number, copy: boolean) {
    if (copy) await api.copyCards([...selectedRows], targetId);
    else await api.moveCards([...selectedRows], targetId);
    setMoveOpen(false);
    setSelectedRows(new Set());
    refresh();
    onChanged();
  }

  async function resetDeck(onlyDue: boolean) {
    await api.resetDeck(glossary.id, onlyDue);
    setResetOpen(false);
    setSelectedRows(new Set());
    refresh();
    onChanged();
  }

  async function togglePause() {
    await api.setDeckPaused(glossary.id, !glossary.paused);
    onChanged();
  }

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    let list = cards;
    if (q) {
      list = cards.filter(
        (c) =>
          c.term.toLowerCase().includes(q) ||
          c.translations.some((t) => t.toLowerCase().includes(q)) ||
          (c.definition ?? '').toLowerCase().includes(q)
      );
    }
    const by = (a: Card, b: Card): number => {
      switch (sort) {
        case 'term':
          return a.term.localeCompare(b.term);
        case 'due':
          // Soonest review first; missing due_at = due now.
          return (parseDb(a.due_at) ?? 0) - (parseDb(b.due_at) ?? 0);
        case 'last_reviewed_at':
          return (b.last_reviewed_at ?? '').localeCompare(a.last_reviewed_at ?? '');
        default:
          return b.created_at.localeCompare(a.created_at);
      }
    };
    return [...list].sort(by);
  }, [cards, search, sort]);

  async function removeGlossary() {
    await api.deleteGlossary(glossary.id);
    onChanged();
    onBack();
  }

  async function saveRename() {
    if (newName.trim() && newName.trim() !== glossary.name) {
      await api.renameGlossary(glossary.id, newName.trim());
      onChanged();
    }
    setRenaming(false);
  }

  return (
    <div className="page">
      <div className="page-header">
        <button className="link-btn" onClick={onBack}>← Decks</button>
        {renaming ? (
          <span className="rename-row">
            <input value={newName} onChange={(e) => setNewName(e.target.value)} autoFocus
              onKeyDown={(e) => e.key === 'Enter' && saveRename()} />
            <button className="primary-btn" onClick={saveRename}>Save</button>
          </span>
        ) : (
          <h2 onDoubleClick={() => setRenaming(true)} title="Double-click to rename">{glossary.name}</h2>
        )}
        <div className="header-actions">
          <button onClick={() => setAdding(true)}>＋ Add card</button>
          <button onClick={() => setResetOpen(true)}>Reset deck</button>
          <button
            className={glossary.paused ? 'primary-btn' : ''}
            onClick={togglePause}
            title={glossary.paused ? 'Resume: cards count toward review again' : 'Pause: hide this deck from the counter and Study'}
          >
            {glossary.paused ? '▶ Resume' : '⏸ Pause'}
          </button>
          <button onClick={() => setRenaming(true)}>Rename</button>
          <ConfirmButton
            label="🗑"
            title="Delete deck"
            confirmLabel="Sure you want to delete this deck?"
            onConfirm={removeGlossary}
          />
        </div>
      </div>

      {glossary.paused && (
        <div className="deck-paused-banner">
          ⏸ Paused — this deck is hidden from the due counter and Study. Its schedule is frozen until you resume.
        </div>
      )}

      {link && (
        <div className="deck-link-banner">
          <span className="deck-link-label">🔗 Linked to collection <b>{link.collection_name}</b> — cards update automatically when its notes change.</span>
          <span style={{ flex: 1 }} />
          <button className="link-btn danger" onClick={detach}>Detach</button>
        </div>
      )}

      <div className="table-controls">
        <input
          type="checkbox"
          className="select-all"
          title="Select all"
          checked={visible.length > 0 && visible.every((c) => selectedRows.has(c.id))}
          onChange={(e) =>
            setSelectedRows(e.target.checked ? new Set(visible.map((c) => c.id)) : new Set())
          }
        />
        <input
          className="search-input"
          placeholder="Search…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>
          <option value="created_at">Newest first</option>
          <option value="last_reviewed_at">Recently reviewed</option>
          <option value="due">Next review first</option>
          <option value="term">Alphabetical</option>
        </select>
        <button disabled={selectedRows.size === 0} onClick={() => setMoveOpen(true)}>
          Move to…
        </button>
        <ConfirmButton
          label="Reset"
          confirmLabel={`Reset ${selectedRows.size}?`}
          disabled={selectedRows.size === 0}
          onConfirm={resetSelected}
        />
        <ConfirmButton
          label="Delete"
          confirmLabel={`Delete ${selectedRows.size}?`}
          disabled={selectedRows.size === 0}
          onConfirm={deleteSelected}
        />
        <span className="count-label">
          {selectedRows.size > 0
            ? `${selectedRows.size} selected`
            : `${visible.length}/${cards.length}`}
        </span>
      </div>

      <div className="dot-legend">
        <span><i style={{ background: '#e0413f' }} /> due</span>
        <span><i style={{ background: 'hsl(55 65% 45%)' }} /> due soon</span>
        <span><i style={{ background: 'hsl(110 65% 45%)' }} /> fresh</span>
        <span><i style={{ background: 'var(--ink-3)' }} /> learned</span>
      </div>

      <div className="card-table">
        {visible.map((c) => {
          const dot = dueDot(c);
          const due = parseDb(c.due_at);
          const last = parseDb(c.last_reviewed_at);
          return (
            <div key={c.id} className="card-row" onClick={() => setEditing(c)}>
              {/* Whole left strip (edge → status dot) is the selection target. */}
              <span
                className="row-select-zone"
                onClick={(e) => {
                  e.stopPropagation();
                  toggleRow(c.id);
                }}
              >
                <input
                  type="checkbox"
                  className="row-check"
                  checked={selectedRows.has(c.id)}
                  onClick={(e) => e.stopPropagation()}
                  onChange={() => toggleRow(c.id)}
                />
                <span className="status-dot" style={{ background: dot.color }} title={dot.label} />
              </span>
              <span className="card-term">{c.term}</span>
              <span className="card-answer">
                {glossary.kind === 'translation' ? c.translations.join(', ') : c.definition}
              </span>
              <span className="card-meta dates">
                {last === null ? 'new' : `rev ${relTime(last)}`}
                {' · due '}
                {due === null || due <= Date.now() ? 'now' : relTime(due)}
              </span>
              <span className="card-meta stats">
                {c.correct_count + c.wrong_count > 0 ? `${c.correct_count}✓ ${c.wrong_count}✗` : ''}
              </span>
            </div>
          );
        })}
        {visible.length === 0 && <div className="empty-state">No cards{search ? ' match the search' : ' yet'}.</div>}
      </div>

      {(editing || adding) && (
        <CardEditorModal
          card={editing}
          glossary={glossary}
          glossaries={glossaries}
          onClose={() => { setEditing(null); setAdding(false); }}
          onChanged={() => { refresh(); onChanged(); }}
        />
      )}

      {moveOpen && (
        <MoveCardsDialog
          glossary={glossary}
          glossaries={glossaries}
          count={selectedRows.size}
          onMove={moveCards}
          onCancel={() => setMoveOpen(false)}
        />
      )}

      {resetOpen && (
        <ResetDeckDialog
          dueCount={cards.filter((c) => { const d = parseDb(c.due_at); return d === null || d <= Date.now(); }).length}
          totalCount={cards.length}
          onHard={() => resetDeck(false)}
          onSoft={() => resetDeck(true)}
          onCancel={() => setResetOpen(false)}
        />
      )}
    </div>
  );
}

/// Move (or copy) the selected cards into another deck of the same kind. Only
/// same-kind decks are offered; stats and due dates carry over either way.
function MoveCardsDialog({
  glossary,
  glossaries,
  count,
  onMove,
  onCancel,
}: {
  glossary: Glossary;
  glossaries: Glossary[];
  count: number;
  onMove: (targetId: number, copy: boolean) => void;
  onCancel: () => void;
}) {
  const targets = useMemo(
    () => glossaries.filter((g) => g.kind === glossary.kind && g.id !== glossary.id),
    [glossaries, glossary],
  );
  const [targetId, setTargetId] = useState(targets[0]?.id ?? 0);
  const [copy, setCopy] = useState(false);
  const canConfirm = targetId > 0 && targets.length > 0;
  useEditorShortcuts(() => canConfirm && onMove(targetId, copy), onCancel);
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>{copy ? 'Copy' : 'Move'} {count} card{count === 1 ? '' : 's'}</h3>
        {targets.length === 0 ? (
          <p className="settings-hint">
            No other {DECK_KIND_LABELS[glossary.kind]} decks to move to — create one first.
          </p>
        ) : (
          <>
            <label className="field">
              <span>Destination deck</span>
              <select value={targetId} onChange={(e) => setTargetId(Number(e.target.value))}>
                {targets.map((g) => (
                  <option key={g.id} value={g.id}>{g.name}</option>
                ))}
              </select>
            </label>
            <label className="field row checkbox">
              <input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} />
              <span>Copy instead of moving <small>(keeps the originals here)</small></span>
            </label>
            <p className="settings-hint">Stats and due dates carry over{copy ? ' to the copies' : ''}.</p>
          </>
        )}
        <div className="modal-actions">
          <button onClick={onCancel}>Cancel</button>
          <button className="primary-btn" disabled={!canConfirm} onClick={() => onMove(targetId, copy)}>
            {copy ? 'Copy' : 'Move'}
          </button>
        </div>
      </div>
    </div>
  );
}

/// Reset-deck confirmation: two distinct destructive choices (all cards vs only
/// the currently-due backlog) plus cancel. Both re-drip the affected cards at
/// the "new cards/day" rate; review-log history is kept either way.
function ResetDeckDialog({
  dueCount,
  totalCount,
  onHard,
  onSoft,
  onCancel,
}: {
  dueCount: number;
  totalCount: number;
  onHard: () => void;
  onSoft: () => void;
  onCancel: () => void;
}) {
  useEditorShortcuts(() => {}, onCancel);
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>Reset deck</h3>
        <p className="settings-hint">
          Send cards back to brand-new and re-introduce them a few per day (shuffled, so batches
          aren't in the deck's original order). Your review history and stats are kept.
        </p>
        <div className="reset-choices">
          <button className="reset-choice" onClick={onHard}>
            <span className="reset-choice-title">Hard reset</span>
            <span className="reset-choice-sub">All {totalCount} cards start over.</span>
          </button>
          <button className="reset-choice" onClick={onSoft} disabled={dueCount === 0}>
            <span className="reset-choice-title">Soft reset</span>
            <span className="reset-choice-sub">
              {dueCount === 0
                ? 'Nothing is due right now.'
                : `Only the ${dueCount} currently-due card${dueCount === 1 ? '' : 's'} — melts the backlog, leaves the rest untouched.`}
            </span>
          </button>
        </div>
        <div className="modal-actions">
          <button onClick={onCancel}>Cancel</button>
        </div>
      </div>
    </div>
  );
}

// ---------------- card editor dispatcher (shared with Study) ----------------

/**
 * Picks the right editor for a deck's kind. Reused by the Decks table and by
 * in-session editing in Study. `glossaries` is only needed for the move-to
 * dropdown on translation/explanation cards; pass `[glossary]` when moving
 * isn't relevant (e.g. from Study).
 */
export function CardEditorModal({
  card,
  glossary,
  glossaries,
  onClose,
  onChanged,
}: {
  card: Card | null;
  glossary: Glossary;
  glossaries: Glossary[];
  onClose: () => void;
  onChanged: () => void;
}) {
  if (glossary.kind === 'frontback' || glossary.kind === 'cloze') {
    return <RichCardEditor card={card} glossary={glossary} onClose={onClose} onChanged={onChanged} />;
  }
  if (glossary.kind === 'image') {
    return <ImageCardEditor card={card} glossary={glossary} onClose={onClose} onChanged={onChanged} />;
  }
  return (
    <CardEditor card={card} glossary={glossary} glossaries={glossaries} onClose={onClose} onChanged={onChanged} />
  );
}

// ---------------- rich card editors (frontback / cloze / image) ----------------

function titleOf(html: string, fallback: string): string {
  const t = stripHtml(html);
  const title = t.slice(0, 60).trim();
  return title || `${fallback} ${new Date().toISOString().slice(11, 19)}`;
}

/// createCard with duplicate-guard retry (auto-derived titles can collide).
async function createWithRetry(card: Parameters<typeof api.createCard>[0]): Promise<void> {
  let term = card.term;
  for (let n = 2; ; n++) {
    try {
      await api.createCard({ ...card, term });
      return;
    } catch (e) {
      if (String(e).includes('already') && n <= 30) term = `${card.term} (${n})`;
      else throw e;
    }
  }
}

export function RichCardEditor({
  card,
  glossary,
  onClose,
  onChanged,
  inline = false,
}: {
  card: Card | null;
  glossary: Glossary;
  onClose: () => void;
  onChanged: () => void;
  /// Render just the form (no modal backdrop) — used inline in the popup.
  inline?: boolean;
}) {
  const isCloze = glossary.kind === 'cloze';
  const parsed = useMemo(() => {
    try {
      return card?.content ? (JSON.parse(card.content) as FrontBackContent & ClozeContent) : null;
    } catch {
      return null;
    }
  }, [card]);
  const [front, setFront] = useState(parsed?.front ?? '');
  const [back, setBack] = useState(parsed?.back ?? '');
  const [text, setText] = useState(parsed?.text ?? '');
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setError(null);
    try {
      let term: string;
      let definition: string;
      let content: string;
      if (isCloze) {
        const html = serializeHtml(text);
        if (!stripHtml(html) && !html.includes('data-media')) throw new Error('Card text is empty');
        if (!html.includes('class="cloze"')) {
          throw new Error('Add at least one spoiler: select text and press […]');
        }
        term = titleOf(html, 'Cloze');
        definition = stripHtml(html);
        // Preserve group/context — a note-derived card loses its multi-cloze
        // identity (and reveal-time context) if the editor drops them on save.
        content = JSON.stringify({ text: html, group: parsed?.group ?? null, context: parsed?.context } satisfies ClozeContent);
      } else {
        const f = serializeHtml(front);
        const b = serializeHtml(back);
        if (!stripHtml(f) && !f.includes('data-media')) throw new Error('The front side is empty');
        term = titleOf(f, 'Card');
        definition = stripHtml(b);
        content = JSON.stringify({ front: f, back: b, context: parsed?.context } satisfies FrontBackContent);
      }
      if (card) {
        await api.updateCard({
          id: card.id, term, translations: [], definition, transcription: null,
          synonyms: [], examples: [], notes: card.notes, content,
        });
      } else {
        await createWithRetry({
          glossary_id: glossary.id, term, translations: [], definition, transcription: null,
          synonyms: [], examples: [], notes: null, content,
        });
      }
      onChanged();
      onClose();
    } catch (e) {
      setError(String(e));
    }
  }

  async function remove() {
    if (!card) return;
    await api.deleteCard(card.id);
    onChanged();
    onClose();
  }

  // Only in the modal — the inline popup variant lets its own window own Esc.
  useEditorShortcuts(save, onClose, !inline);

  const fields = isCloze ? (
    <label className="field">
      <span>Text <small>(select a fragment and press […] to make it a spoiler)</small></span>
      <RichTextEditor initialHtml={parsed?.text ?? ''} onChange={setText} allowCloze
        placeholder="Type the sentence or fact…" />
    </label>
  ) : (
    <>
      <label className="field">
        <span>Front</span>
        <RichTextEditor initialHtml={parsed?.front ?? ''} onChange={setFront}
          placeholder="Question side…" />
      </label>
      <label className="field">
        <span>Back</span>
        <RichTextEditor initialHtml={parsed?.back ?? ''} onChange={setBack}
          placeholder="Answer side…" />
      </label>
    </>
  );

  // Inline (popup): just the form + a Save button, no modal chrome. Saving
  // resets the fields for the next card via a key bump in the parent.
  if (inline) {
    return (
      <div className="rich-inline">
        {fields}
        {error && <div className="lookup-error">{error}</div>}
        <button className="primary-btn big" onClick={save}>Save card</button>
      </div>
    );
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal wide rich" onClick={(e) => e.stopPropagation()}>
        <h3>{card ? 'Edit card' : 'New card'}</h3>
        {fields}
        {error && <div className="lookup-error">{error}</div>}
        <div className="modal-actions">
          {card && (
            <ConfirmButton label="Delete" confirmLabel="Delete this card?" onConfirm={remove} />
          )}
          <span className="spacer" />
          <button onClick={onClose}>Cancel <span className="kbd-hint">Esc</span></button>
          <button className="primary-btn" onClick={save}>Save <span className="kbd-hint">⌘⏎</span></button>
        </div>
      </div>
    </div>
  );
}

function ImageCardEditor({
  card,
  glossary,
  onClose,
  onChanged,
}: {
  card: Card | null;
  glossary: Glossary;
  onClose: () => void;
  onChanged: () => void;
}) {
  const parsed = useMemo(() => {
    try {
      return card?.content ? (JSON.parse(card.content) as ImageContent) : null;
    } catch {
      return null;
    }
  }, [card]);
  const [value, setValue] = useState<ImageContent | null>(parsed);
  const [title, setTitle] = useState(card ? card.term.replace(/ — \d+$/, '') : '');
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setError(null);
    try {
      if (!value?.image) throw new Error('Choose or paste an image first');
      if (value.stickers.length === 0) throw new Error('Draw at least one spoiler sticker');
      if (card) {
        // Editing one existing card: keep its target, clamped to live stickers.
        const target = (parsed?.target ?? [0]).filter((i) => i < value.stickers.length);
        const content = JSON.stringify({ ...value, target: target.length ? target : [0] });
        await api.updateCard({
          id: card.id, term: title.trim() || card.term, translations: [], definition: null,
          transcription: null, synonyms: [], examples: [], notes: card.notes, content,
        });
      } else {
        // One card per sticker.
        const base = title.trim() || 'Image';
        for (let i = 0; i < value.stickers.length; i++) {
          const content = JSON.stringify({ ...value, target: [i] } satisfies ImageContent);
          await createWithRetry({
            glossary_id: glossary.id, term: `${base} — ${i + 1}`, translations: [],
            definition: null, transcription: null, synonyms: [], examples: [], notes: null, content,
          });
        }
      }
      onChanged();
      onClose();
    } catch (e) {
      setError(String(e));
    }
  }

  async function remove() {
    if (!card) return;
    await api.deleteCard(card.id);
    onChanged();
    onClose();
  }

  useEditorShortcuts(save, onClose);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal wide rich" onClick={(e) => e.stopPropagation()}>
        <h3>{card ? 'Edit image card' : 'New image cards'}</h3>
        <label className="field">
          <span>Title</span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Heart anatomy" />
        </label>
        <ImageOcclusionEditor value={value} onChange={setValue} />
        {card && parsed && (
          <p className="settings-hint">This card asks about sticker #{(parsed.target[0] ?? 0) + 1}.</p>
        )}
        {error && <div className="lookup-error">{error}</div>}
        <div className="modal-actions">
          {card && (
            <ConfirmButton label="Delete" confirmLabel="Delete this card?" onConfirm={remove} />
          )}
          <span className="spacer" />
          <button onClick={onClose}>Cancel <span className="kbd-hint">Esc</span></button>
          <button className="primary-btn" onClick={save}>
            {card ? 'Save' : `Create ${value?.stickers.length || ''} card${(value?.stickers.length ?? 0) === 1 ? '' : 's'}`} <span className="kbd-hint">⏎</span>
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------- card editor / manual creation ----------------

function CardEditor({
  card,
  glossary,
  glossaries,
  onClose,
  onChanged,
}: {
  card: Card | null;
  glossary: Glossary;
  glossaries: Glossary[];
  onClose: () => void;
  onChanged: () => void;
}) {
  const [term, setTerm] = useState(card?.term ?? '');
  const [translations, setTranslations] = useState((card?.translations ?? []).join('; '));
  const [definition, setDefinition] = useState(card?.definition ?? '');
  const [transcription, setTranscription] = useState(card?.transcription ?? '');
  const [synonyms, setSynonyms] = useState((card?.synonyms ?? []).join('; '));
  const [examples, setExamples] = useState((card?.examples ?? []).join('\n'));
  const [notes, setNotes] = useState(card?.notes ?? '');
  const [moveTo, setMoveTo] = useState(glossary.id);
  const [error, setError] = useState<string | null>(null);

  const parseList = (s: string) => s.split(';').map((x) => x.trim()).filter(Boolean);

  async function save() {
    if (!term.trim()) { setError('Term is required'); return; }
    try {
      if (card) {
        await api.updateCard({
          id: card.id,
          term: term.trim(),
          translations: parseList(translations),
          definition: definition.trim() || null,
          transcription: transcription.trim() || null,
          synonyms: parseList(synonyms),
          examples: examples.split('\n').map((x) => x.trim()).filter(Boolean),
          notes: notes.trim() || null,
        });
        if (moveTo !== glossary.id) await api.moveCard(card.id, moveTo);
      } else {
        await api.createCard({
          glossary_id: glossary.id,
          term: term.trim(),
          translations: parseList(translations),
          definition: definition.trim() || null,
          transcription: transcription.trim() || null,
          synonyms: parseList(synonyms),
          examples: examples.split('\n').map((x) => x.trim()).filter(Boolean),
          notes: notes.trim() || null,
        });
      }
      onChanged();
      onClose();
    } catch (e) {
      setError(String(e));
    }
  }

  async function remove() {
    if (!card) return;
    await api.deleteCard(card.id);
    onChanged();
    onClose();
  }

  useEditorShortcuts(save, onClose);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal wide" onClick={(e) => e.stopPropagation()}>
        <h3>{card ? 'Edit card' : 'New card'}</h3>
        <label className="field"><span>Term</span>
          <input value={term} onChange={(e) => setTerm(e.target.value)} autoFocus />
        </label>
        {glossary.kind === 'translation' ? (
          <label className="field"><span>Translations <small>(separate with ;)</small></span>
            <input value={translations} onChange={(e) => setTranslations(e.target.value)} />
          </label>
        ) : null}
        <label className="field"><span>Definition</span>
          <textarea value={definition} onChange={(e) => setDefinition(e.target.value)} rows={2} />
        </label>
        <label className="field"><span>Transcription</span>
          <input value={transcription} onChange={(e) => setTranscription(e.target.value)} />
        </label>
        <label className="field"><span>Synonyms <small>(separate with ;)</small></span>
          <input value={synonyms} onChange={(e) => setSynonyms(e.target.value)} />
        </label>
        <label className="field"><span>Examples <small>(one per line)</small></span>
          <textarea value={examples} onChange={(e) => setExamples(e.target.value)} rows={2} />
        </label>
        <label className="field"><span>Notes</span>
          <input value={notes} onChange={(e) => setNotes(e.target.value)} />
        </label>
        {card && (
          <label className="field"><span>Glossary</span>
            <select value={moveTo} onChange={(e) => setMoveTo(Number(e.target.value))}>
              {glossaries.filter((g) => g.kind === glossary.kind).map((g) => (
                <option key={g.id} value={g.id}>{g.name}</option>
              ))}
            </select>
          </label>
        )}
        {card && (
          <div className="card-stats-line">
            Added {card.created_at.slice(0, 10)}
            {card.last_reviewed_at && ` · last reviewed ${card.last_reviewed_at.slice(0, 10)}`}
            {` · ${card.correct_count}✓ ${card.wrong_count}✗ · ${card.status}`}
            {card.learned_at && ` (learned ${card.learned_at.slice(0, 10)})`}
          </div>
        )}
        {error && <div className="lookup-error">{error}</div>}
        <div className="modal-actions">
          {card && (
            <ConfirmButton
              label="Delete"
              confirmLabel="Delete this card?"
              onConfirm={remove}
            />
          )}
          <span className="spacer" />
          <button onClick={onClose}>Cancel <span className="kbd-hint">Esc</span></button>
          <button className="primary-btn" onClick={save}>Save <span className="kbd-hint">⏎</span></button>
        </div>
      </div>
    </div>
  );
}
