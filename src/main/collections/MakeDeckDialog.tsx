import { useEffect, useMemo, useState } from 'react';
import { listNotes, getNote, makeDeckFromCollection, updateDeckRecipe } from '../../api';
import { ATTR_TYPE_LABELS } from '../../types';
import type { Attribute, CollectionDetail, NoteDetail, Recipe } from '../../types';
import { renderValueHtml, NO_AUTO } from './fields';
import RichHtml from '../../components/RichHtml';

type DeckKind = 'frontback' | 'cloze';

/**
 * Modal: build a derived deck from a collection. The user picks which
 * attributes map onto the Front / Back / Context sides (an ordered recipe),
 * then one card is materialized per Note. Cloze decks use Front + Context only
 * (the cloze markup lives inside the front attribute values).
 */
export default function MakeDeckDialog({
  collection,
  deck,
  onClose,
  onCreated,
}: {
  collection: CollectionDetail;
  /** When set, edit this existing linked deck's recipe instead of creating one. */
  deck?: { id: number; name: string; kind: DeckKind; recipe: Recipe };
  onClose: () => void;
  onCreated: (deckId: number) => void;
}) {
  const meta = collection.collection;
  const attributes = collection.attributes;
  const editing = !!deck;

  const [name, setName] = useState(deck?.name ?? `${meta.name} deck`);
  const [kind, setKind] = useState<DeckKind>(deck?.kind ?? 'frontback');
  const [front, setFront] = useState<number[]>(deck?.recipe.front ?? []);
  const [back, setBack] = useState<number[]>(deck?.recipe.back ?? []);
  const [context, setContext] = useState<number[]>(deck?.recipe.context ?? []);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);

  // First-note preview state.
  const [note, setNote] = useState<NoteDetail | null>(null);
  const [previewMsg, setPreviewMsg] = useState('');

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const rows = await listNotes(meta.id);
        if (!live) return;
        if (rows.length === 0) {
          setPreviewMsg('No notes yet — preview unavailable');
          setNote(null);
          return;
        }
        // Preview the FIRST-added note (lowest id) — usually the most complete.
        const first = rows.reduce((a, b) => (a.id < b.id ? a : b));
        const detail = await getNote(first.id);
        if (!live) return;
        setNote(detail);
        setPreviewMsg('');
      } catch (e) {
        if (!live) return;
        setPreviewMsg('No notes yet — preview unavailable');
        setNote(null);
      }
    })();
    return () => {
      live = false;
    };
  }, [meta.id]);

  const attrById = useMemo(() => {
    const m = new Map<number, Attribute>();
    for (const a of attributes) m.set(a.id, a);
    return m;
  }, [attributes]);

  const values = useMemo(() => {
    const m = new Map<number, string>();
    if (note) for (const v of note.values) m.set(v.attribute_id, v.value);
    return m;
  }, [note]);

  function toggle(list: number[], setList: (v: number[]) => void, id: number, checked: boolean) {
    if (checked) {
      if (!list.includes(id)) setList([...list, id]);
    } else {
      setList(list.filter((x) => x !== id));
    }
  }

  function setKindSafe(next: DeckKind) {
    setKind(next);
    if (next === 'cloze') setBack([]);
  }

  /** Concatenate the rendered HTML of an ordered attribute-id list, joined by <br>. */
  function sideHtml(ids: number[]): string {
    return ids
      .map((id) => {
        const a = attrById.get(id);
        if (!a) return '';
        return renderValueHtml(a.atype, values.get(id) ?? '');
      })
      .filter((h) => h.length > 0)
      .join('<br>');
  }

  const backDisabled = kind === 'cloze';

  function renderPicker(
    title: string,
    list: number[],
    setList: (v: number[]) => void,
    opts?: { disabled?: boolean; hint?: string },
  ) {
    const disabled = opts?.disabled ?? false;
    return (
      <div className={`attr-pick${disabled ? ' disabled' : ''}`}>
        <div className="attr-pick-title">
          {title}
          {opts?.hint ? <span className="attr-pick-hint"> {opts.hint}</span> : null}
        </div>
        {attributes.map((a) => {
          const order = list.indexOf(a.id);
          const checked = order >= 0;
          return (
            <label key={a.id} className="attr-pick-row">
              <input
                type="checkbox"
                checked={checked}
                disabled={disabled}
                onChange={(e) => toggle(list, setList, a.id, e.target.checked)}
              />
              <span className="attr-pick-name">{a.name}</span>
              <span className="attr-pick-type">{ATTR_TYPE_LABELS[a.atype]}</span>
              {checked && list.length > 1 ? <span className="attr-pick-order">{order + 1}</span> : null}
            </label>
          );
        })}
      </div>
    );
  }

  async function create() {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Please enter a deck name.');
      return;
    }
    if (front.length < 1) {
      setError('Pick at least one Front attribute.');
      return;
    }
    if (kind === 'frontback' && back.length < 1) {
      setError('Pick at least one Back attribute.');
      return;
    }
    setError('');
    setCreating(true);
    const recipe: Recipe = { front, back: kind === 'cloze' ? [] : back, context };
    try {
      if (editing && deck) {
        await updateDeckRecipe(deck.id, kind, recipe);
        onCreated(deck.id);
      } else {
        const deckId = await makeDeckFromCollection(meta.id, trimmed, kind, recipe);
        onCreated(deckId);
      }
    } catch (e) {
      setError(`Could not save deck: ${e instanceof Error ? e.message : String(e)}`);
      setCreating(false);
    }
  }

  const frontHtml = sideHtml(front);
  const backHtml = sideHtml(back);
  const contextFields = context
    .map((id) => attrById.get(id))
    .filter((a): a is Attribute => !!a)
    .map((a) => ({ attr: a, html: renderValueHtml(a.atype, values.get(a.id) ?? '') }));

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal make-deck" onClick={(e) => e.stopPropagation()}>
        <h2>{editing ? `Edit deck mapping — “${deck!.name}”` : `Make a deck from “${meta.name}”`}</h2>

        {!editing && (
          <label className="make-deck-label">
            Deck name
            <input
              className="field-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Deck name"
              {...NO_AUTO}
            />
          </label>
        )}

        <div className="make-deck-kind">
          <span className="make-deck-label">Deck type</span>
          <label>
            <input
              type="radio"
              name="deck-kind"
              checked={kind === 'frontback'}
              onChange={() => setKindSafe('frontback')}
            />
            Front-Back
          </label>
          <label>
            <input
              type="radio"
              name="deck-kind"
              checked={kind === 'cloze'}
              onChange={() => setKindSafe('cloze')}
            />
            Cloze
          </label>
        </div>

        <div className="make-deck-pickers">
          {renderPicker('Front', front, setFront, { hint: '(required)' })}
          {!backDisabled &&
            renderPicker('Back', back, setBack, { disabled: backDisabled, hint: '(required)' })}
          {renderPicker('Context', context, setContext, { hint: '(optional)' })}
        </div>

        <div className="deck-preview">
          {previewMsg ? (
            <div className="deck-preview-empty">{previewMsg}</div>
          ) : (
            <>
              <div className="preview-front">
                <RichHtml html={frontHtml} spoilers="covered" />
              </div>
              <div className="preview-answer">
                <div className="preview-answer-label">Answer / revealed</div>
                <RichHtml html={kind === 'cloze' ? frontHtml : backHtml} spoilers="revealed" />
                {contextFields.map(({ attr, html }) => (
                  <div className="ctx-field" key={attr.id}>
                    <span className="ctx-label">{attr.name}</span>
                    <RichHtml html={html} />
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        {error ? <div className="make-deck-error">{error}</div> : null}

        <div className="modal-actions">
          <button type="button" className="link-btn" onClick={onClose} disabled={creating}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={create} disabled={creating}>
            {creating ? 'Saving…' : editing ? 'Save' : 'Create'}
          </button>
        </div>
      </div>
    </div>
  );
}
