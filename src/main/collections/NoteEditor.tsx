import { useEffect, useMemo, useState } from 'react';
import * as api from '../../api';
import { stripHtml } from '../../media';
import { ATTR_TYPE_LABELS, type CollectionDetail, type NoteValue } from '../../types';
import { AttributeInput } from './fields';

/**
 * Create or edit one Note. Every attribute is its own segment (label + type +
 * widget); the whole form scrolls vertically. Media reuses the shared store;
 * long-text reuses the rich editor (with multi-cloze spoiler zones).
 */
export default function NoteEditor({
  collection,
  noteId,
  onDone,
}: {
  collection: CollectionDetail;
  noteId: number | null;
  onDone: (savedId: number | null) => void;
}) {
  const attrs = collection.attributes;
  const keyAttr = useMemo(() => attrs.find((a) => a.is_key), [attrs]);
  const [values, setValues] = useState<Record<number, string>>({});
  const [loading, setLoading] = useState(noteId !== null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    if (noteId === null) {
      // New note: pre-fill link fields with a deletable https:// prefix.
      const init: Record<number, string> = {};
      attrs.forEach((a) => {
        if (a.atype === 'link') init[a.id] = 'https://';
      });
      setValues(init);
      setLoading(false);
      return;
    }
    setLoading(true);
    api.getNote(noteId).then((n) => {
      if (!live) return;
      const map: Record<number, string> = {};
      n.values.forEach((v) => (map[v.attribute_id] = v.value));
      setValues(map);
      setLoading(false);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteId]);

  function setValue(attrId: number, v: string) {
    setValues((prev) => ({ ...prev, [attrId]: v }));
  }

  function keyFilled(): boolean {
    if (!keyAttr) return true;
    const raw = values[keyAttr.id] ?? '';
    // Must match what save() actually persists, or a "filled" key can be
    // stripped on save (longtext markup-only → empty; link left at its
    // default https:// prefix → dropped by the save filter below).
    if (keyAttr.atype === 'longtext') return stripHtml(raw).length > 0;
    if (keyAttr.atype === 'link') return raw.trim() !== '' && raw.trim() !== 'https://';
    return raw.trim().length > 0;
  }

  async function save() {
    if (!keyFilled()) {
      setError(`"${keyAttr?.name}" (the key) can't be empty`);
      return;
    }
    setError('');
    setSaving(true);
    try {
      const payload: NoteValue[] = attrs
        .map((a) => ({ attribute_id: a.id, value: values[a.id] ?? '' }))
        // Drop empties and bare "https://" link prefixes left untouched.
        .filter((v) => v.value.trim() !== '' && v.value.trim() !== 'https://');
      const savedId =
        noteId === null
          ? await api.createNote(collection.collection.id, payload)
          : (await api.updateNote(noteId, payload), noteId);
      onDone(savedId);
    } catch (e) {
      setError(String(e));
      setSaving(false);
    }
  }

  async function remove() {
    if (noteId === null) return;
    const ok = window.confirm(
      'Delete this Note?\n\nAny cards derived from it (in linked decks) will also be deleted. ' +
        'If you want to keep those cards, detach the deck from this collection first (from the deck’s detail view), then delete.',
    );
    if (!ok) return;
    try {
      await api.deleteNote(noteId);
      onDone(null);
    } catch (e) {
      setError(String(e));
    }
  }

  if (loading) return <div className="note-editor-page loading">Loading…</div>;

  return (
    <div className="note-editor-page">
      <div className="note-editor-bar">
        <button className="link-btn" onClick={() => onDone(null)}>← {collection.collection.name}</button>
        <h2>{noteId === null ? 'New note' : 'Edit note'}</h2>
        <span style={{ flex: 1 }} />
        {noteId !== null && (
          <button className="link-btn danger" onClick={remove}>
            Delete note
          </button>
        )}
        <button className="btn" onClick={() => onDone(null)}>
          Cancel
        </button>
        <button className="btn btn-primary" onClick={save} disabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>

      <div className="note-editor-body">
        <div className="note-fields">
          {attrs.map((a) => (
            <div className="note-field" key={a.id}>
              <div className="note-field-label">
                <span className="note-field-name">
                  {a.name}
                  {a.is_key && <span className="key-badge" title="Key / title">★</span>}
                </span>
                <span className="note-field-type">{ATTR_TYPE_LABELS[a.atype]}</span>
              </div>
              <div className="note-field-control">
                <AttributeInput attr={a} value={values[a.id] ?? ''} onChange={(v) => setValue(a.id, v)} />
              </div>
            </div>
          ))}
        </div>
        {error && <div className="form-error">{error}</div>}
      </div>
    </div>
  );
}
