import { useCallback, useEffect, useRef, useState } from 'react';
import LookupPanel from '../components/LookupPanel';
import { RichCardEditor } from '../main/Glossaries';
import type { Glossary } from '../types';
import * as api from '../api';

type CardType = 'translate' | 'frontback' | 'cloze' | 'image';

const TYPE_TABS: { id: CardType; label: string }[] = [
  { id: 'translate', label: 'Translate' },
  { id: 'frontback', label: 'Front / Back' },
  { id: 'cloze', label: 'Cloze' },
  { id: 'image', label: 'Image' },
];

export default function PopupApp() {
  const saveRef = useRef<() => void>(() => {});
  const [due, setDue] = useState(0);
  const [activeType, setActiveType] = useState<CardType>('translate');

  useEffect(() => {
    // Hotkey B (global) → save; Esc → dismiss.
    let unSave: (() => void) | undefined;
    let unOpen: (() => void) | undefined;
    import('@tauri-apps/api/event').then(({ listen }) => {
      listen('popup-save', () => saveRef.current()).then((u) => (unSave = u));
      listen('popup-open', () => {
        api.getDueCount().then(setDue).catch(() => {});
        // Always land on the lookup view (a clipboard image just means the
        // input isn't seeded — decided on the Rust side).
        setActiveType('translate');
      }).then((u) => (unOpen = u));
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') api.hidePopup();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      unSave?.();
      unOpen?.();
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  // Translate tab sizes itself (LookupPanel widens for dual results). The
  // manual card forms need a taller window; the image tab stays compact.
  useEffect(() => {
    if (activeType === 'frontback' || activeType === 'cloze') api.resizePopup(560, 720);
    else if (activeType === 'image') api.resizePopup(480, 620);
  }, [activeType]);

  return (
    <div className="popup-shell">
      <div className="popup-drag" data-tauri-drag-region>
        <span className="popup-title" data-tauri-drag-region>VocApp</span>
        <div className="popup-nav">
          <button className="nav-link" onClick={() => api.openMain('glossaries')}>Open app</button>
          <button className="nav-link" onClick={() => api.openMain('study')}>
            Study{due > 0 ? ` (${due})` : ''}
          </button>
          <button className="popup-close" onClick={() => api.hidePopup()} title="Close (Esc)">✕</button>
        </div>
      </div>

      <div className="type-tabs">
        {TYPE_TABS.map((t) => (
          <button
            key={t.id}
            className={`type-tab ${activeType === t.id ? 'active' : ''}`}
            onClick={() => setActiveType(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {activeType === 'translate' && (
        <LookupPanel variant="popup" registerSaveHandler={(fn) => (saveRef.current = fn)} />
      )}
      {(activeType === 'frontback' || activeType === 'cloze') && <RichCardTab kind={activeType} />}
      {activeType === 'image' && (
        <div className="popup-image-note">
          <p>Image-occlusion cards are drawn in the main app, where there's room to place the boxes.</p>
          <button className="primary-btn" onClick={() => api.openMain('glossaries')}>Open image editor</button>
        </div>
      )}
    </div>
  );
}

/// Front/Back + Cloze creation in the popup: pick (or create) a deck of the
/// kind, then use the same RichCardEditor the main app uses.
function RichCardTab({ kind }: { kind: 'frontback' | 'cloze' }) {
  const [decks, setDecks] = useState<Glossary[]>([]);
  const [deckId, setDeckId] = useState(0);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [formKey, setFormKey] = useState(0); // bump to reset the editor after a save
  const stickyKey = `voc.rich.deck.${kind}`;
  const defaultName = kind === 'cloze' ? 'Cloze cards' : 'Front/Back cards';

  const refresh = useCallback(() => {
    api.listGlossaries().then((gs) => {
      const mine = gs.filter((g) => g.kind === kind);
      setDecks(mine);
      const sticky = Number(localStorage.getItem(stickyKey) ?? '0');
      setDeckId((cur) => (cur && mine.some((g) => g.id === cur) ? cur : mine.find((g) => g.id === sticky)?.id ?? mine[0]?.id ?? 0));
    }).catch(() => {});
  }, [kind, stickyKey]);
  useEffect(refresh, [refresh]);

  const deck = decks.find((g) => g.id === deckId) ?? null;

  async function createDeck() {
    try {
      const id = await api.createGlossary(newName.trim() || defaultName, '', '', kind);
      localStorage.setItem(stickyKey, String(id));
      setNewName('');
      setCreating(false);
      setDeckId(id);
      refresh();
    } catch {
      /* ignore — duplicate name etc. */
    }
  }

  return (
    <div className="popup-card-form">
      <div className="deck-picker">
        <label>Deck</label>
        <select
          value={deckId}
          onChange={(e) => {
            if (e.target.value === 'new') { setCreating(true); return; }
            const id = Number(e.target.value);
            setDeckId(id);
            localStorage.setItem(stickyKey, String(id));
          }}
        >
          {decks.length === 0 && <option value={0}>No decks yet — create one</option>}
          {decks.map((g) => (
            <option key={g.id} value={g.id}>{g.name}</option>
          ))}
          <option value="new">＋ New deck…</option>
        </select>
      </div>

      {creating && (
        <div className="deck-new">
          <input autoFocus value={newName} onChange={(e) => setNewName(e.target.value)} placeholder={defaultName} />
          <button className="primary-btn" onClick={createDeck}>Create</button>
          <button onClick={() => setCreating(false)}>Cancel</button>
        </div>
      )}

      {savedMsg && <div className="lookup-status">{savedMsg}</div>}

      {deck ? (
        <RichCardEditor
          inline
          key={`${deck.id}-${formKey}`}
          card={null}
          glossary={deck}
          onClose={() => {}}
          onChanged={() => {
            setSavedMsg('Saved ✓ — add another below');
            setFormKey((k) => k + 1);
          }}
        />
      ) : (
        <div className="lookup-status">Pick or create a deck to add cards.</div>
      )}
    </div>
  );
}
