import { useEffect, useRef, useState } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import * as api from '../../api';
import { ATTR_TYPE_LABELS, isMediaType } from '../../types';
import type { AttrType, Attribute, CollectionDetail, NewAttribute } from '../../types';
import { MediaThumb, NO_AUTO } from './fields';

/** Every attribute type, in the declared label order — for the <select> options. */
const ATTR_TYPES = Object.keys(ATTR_TYPE_LABELS) as AttrType[];

const COVER_FILTERS = [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic'] }];

/** Pick an image off disk and copy it into the media dir; returns its filename. */
async function pickCover(): Promise<string | null> {
  const picked = await openDialog({ multiple: false, filters: COVER_FILTERS });
  if (typeof picked !== 'string') return null;
  return api.saveMediaFromPath(picked);
}

/**
 * Modal for creating or editing a Collection (a named set of Notes that share an
 * attribute schema). In create mode everything is buffered locally until Save; in
 * edit mode each change is a live API call followed by a reload.
 */
export default function SchemaEditor({
  collectionId,
  onDone,
}: {
  collectionId: number | null; // null = create a new collection
  onDone: (savedId: number | null) => void; // savedId on save; null on cancel
}) {
  return (
    <div className="modal-backdrop" onClick={() => onDone(null)}>
      <div className="modal schema-editor" onClick={(e) => e.stopPropagation()}>
        {collectionId === null ? (
          <CreateMode onDone={onDone} />
        ) : (
          <EditMode collectionId={collectionId} onDone={onDone} />
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- create mode

interface DraftRow {
  uid: number;
  name: string;
  atype: AttrType;
  isKey: boolean;
}

function CreateMode({ onDone }: { onDone: (savedId: number | null) => void }) {
  const uidRef = useRef(2);
  const [name, setName] = useState('');
  const [cover, setCover] = useState<string | null>(null);
  const [rows, setRows] = useState<DraftRow[]>([
    { uid: 0, name: '', atype: 'text', isKey: true },
    { uid: 1, name: '', atype: 'text', isKey: false },
  ]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function patchRow(uid: number, patch: Partial<DraftRow>) {
    setRows((rs) => rs.map((r) => (r.uid === uid ? { ...r, ...patch } : r)));
  }

  function chooseKey(uid: number) {
    setRows((rs) => rs.map((r) => ({ ...r, isKey: r.uid === uid })));
  }

  function addRow() {
    setRows((rs) => [...rs, { uid: uidRef.current++, name: '', atype: 'text', isKey: false }]);
  }

  function removeRow(uid: number) {
    setRows((rs) => {
      const next = rs.filter((r) => r.uid !== uid);
      // Keep exactly one key: if we just removed it, promote the first remaining row.
      if (next.length && !next.some((r) => r.isKey)) {
        next[0] = { ...next[0], isKey: true };
      }
      return next;
    });
  }

  function move(index: number, delta: number) {
    setRows((rs) => {
      const target = index + delta;
      if (target < 0 || target >= rs.length) return rs;
      const next = [...rs];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  async function chooseCover() {
    try {
      const fname = await pickCover();
      if (fname) setCover(fname);
    } catch (e) {
      setError(String(e));
    }
  }

  async function save() {
    const trimmedName = name.trim();
    if (!trimmedName) return setError('Give the collection a name.');
    if (rows.length < 2) return setError('A collection needs at least two attributes.');
    if (rows.some((r) => !r.name.trim())) return setError('Every attribute needs a name.');
    if (rows.filter((r) => r.isKey).length !== 1) return setError('Exactly one attribute must be the key.');

    setBusy(true);
    setError(null);
    try {
      const attributes: NewAttribute[] = rows.map((r) => ({
        name: r.name.trim(),
        atype: r.atype,
        is_key: r.isKey,
      }));
      const newId = await api.createCollection(trimmedName, cover, attributes);
      onDone(newId);
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }

  return (
    <>
      <header className="modal-header">
        <h2>New collection</h2>
        <button type="button" className="link-btn" aria-label="Cancel" onClick={() => onDone(null)}>
          ✕
        </button>
      </header>

      <label className="field-label">Name</label>
      <input
        className="field-input"
        value={name}
        placeholder="Collection name"
        autoFocus
        onChange={(e) => setName(e.target.value)}
        {...NO_AUTO}
      />

      <label className="field-label">Cover image</label>
      <div className="cover-picker">
        {cover ? (
          <>
            <MediaThumb name={cover} className="cover-thumb" />
            <button type="button" className="link-btn danger" onClick={() => setCover(null)}>
              Remove
            </button>
          </>
        ) : (
          <button type="button" className="rte-btn" onClick={chooseCover}>
            📎 Choose cover
          </button>
        )}
      </div>

      <label className="field-label">Attributes</label>
      <div className="attr-list">
        {rows.map((row, i) => (
          <div className="attr-row" key={row.uid}>
            <input
              className="attr-name field-input"
              value={row.name}
              placeholder="Attribute name"
              onChange={(e) => patchRow(row.uid, { name: e.target.value })}
              {...NO_AUTO}
            />
            <select
              className="attr-type"
              value={row.atype}
              onChange={(e) => patchRow(row.uid, { atype: e.target.value as AttrType })}
            >
              {ATTR_TYPES.map((t) => (
                <option key={t} value={t}>
                  {ATTR_TYPE_LABELS[t]}
                </option>
              ))}
            </select>
            <label className="attr-key" title="Key / title attribute">
              <input
                type="radio"
                name="create-key"
                checked={row.isKey}
                onChange={() => chooseKey(row.uid)}
              />{' '}
              key
            </label>
            <div className="attr-actions">
              <button type="button" className="link-btn" disabled={i === 0} onClick={() => move(i, -1)} title="Move up">
                ↑
              </button>
              <button
                type="button"
                className="link-btn"
                disabled={i === rows.length - 1}
                onClick={() => move(i, 1)}
                title="Move down"
              >
                ↓
              </button>
              <button
                type="button"
                className="link-btn danger"
                disabled={rows.length <= 1}
                onClick={() => removeRow(row.uid)}
                title="Delete attribute"
              >
                🗑
              </button>
            </div>
          </div>
        ))}
      </div>

      <button type="button" className="link-btn" onClick={addRow}>
        + Add attribute
      </button>

      {error && <p className="form-error">{error}</p>}

      <footer className="modal-footer">
        <button type="button" className="btn" onClick={() => onDone(null)}>
          Cancel
        </button>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={save}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </footer>
    </>
  );
}

// ------------------------------------------------------------------ edit mode

function EditMode({
  collectionId,
  onDone,
}: {
  collectionId: number;
  onDone: (savedId: number | null) => void;
}) {
  const [detail, setDetail] = useState<CollectionDetail | null>(null);
  const [name, setName] = useState('');
  const [cover, setCover] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Inline "add attribute" row.
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [newType, setNewType] = useState<AttrType>('text');

  // Inline rename state.
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editingName, setEditingName] = useState('');

  async function reload() {
    try {
      const d = await api.getCollection(collectionId);
      setDetail(d);
      setName(d.collection.name);
      setCover(d.collection.cover_media);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }

  useEffect(() => {
    reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collectionId]);

  async function saveMeta(nextName: string, nextCover: string | null) {
    try {
      await api.updateCollectionMeta(collectionId, nextName.trim(), nextCover);
      await reload();
    } catch (e) {
      setError(String(e));
    }
  }

  async function chooseCover() {
    try {
      const fname = await pickCover();
      if (fname) await saveMeta(name, fname);
    } catch (e) {
      setError(String(e));
    }
  }

  async function confirmAdd() {
    const n = newName.trim();
    if (!n) return setError('Give the new attribute a name.');
    try {
      await api.addAttribute(collectionId, n, newType);
      setAdding(false);
      setNewName('');
      setNewType('text');
      await reload();
    } catch (e) {
      setError(String(e));
    }
  }

  async function commitRename() {
    if (editingId === null) return;
    const n = editingName.trim();
    const id = editingId;
    setEditingId(null);
    if (!n) return; // ignore empty rename
    try {
      await api.renameAttribute(id, n);
      await reload();
    } catch (e) {
      setError(String(e));
    }
  }

  async function move(index: number, delta: number) {
    if (!detail) return;
    const attrs = sortedAttrs(detail);
    const target = index + delta;
    if (target < 0 || target >= attrs.length) return;
    const ordered = attrs.map((a) => a.id);
    [ordered[index], ordered[target]] = [ordered[target], ordered[index]];
    try {
      await api.reorderAttributes(ordered);
      await reload();
    } catch (e) {
      setError(String(e));
    }
  }

  async function chooseKey(attrId: number) {
    try {
      await api.setKeyAttribute(collectionId, attrId);
      await reload();
    } catch (e) {
      setError(String(e));
    }
  }

  async function changeType(attr: Attribute, next: AttrType) {
    if (next === attr.atype || !detail) return;
    const noteCount = detail.collection.note_count;
    const crossingMedia = (isMediaType(attr.atype) || isMediaType(next)) && attr.atype !== next;
    if (noteCount > 0 && crossingMedia) {
      if (
        !window.confirm(
          `Converting "${attr.name}" across the media boundary will permanently delete its stored values in all ${noteCount} note(s).`,
        )
      )
        return;
      if (!window.confirm('This cannot be undone. Delete those values and change the type?')) return;
    }
    try {
      await api.changeAttributeType(attr.id, next);
      await reload();
    } catch (e) {
      setError(String(e));
    }
  }

  async function del(attr: Attribute) {
    if (
      !window.confirm(
        `Delete attribute "${attr.name}"? Its data across every note will be destroyed. Any deck linked through this attribute will be detached from the collection.`,
      )
    )
      return;
    if (!window.confirm('This is permanent and cannot be undone. Delete it?')) return;
    try {
      await api.deleteAttribute(attr.id);
      await reload();
    } catch (e) {
      setError(String(e));
    }
  }

  if (!detail) {
    return (
      <>
        <header className="modal-header">
          <h2>Edit collection</h2>
          <button type="button" className="link-btn" aria-label="Close" onClick={() => onDone(null)}>
            ✕
          </button>
        </header>
        {error ? <p className="form-error">{error}</p> : <p>Loading…</p>}
      </>
    );
  }

  const attrs = sortedAttrs(detail);
  const noteCount = detail.collection.note_count;

  return (
    <>
      <header className="modal-header">
        <h2>Edit collection</h2>
        <button type="button" className="link-btn" aria-label="Close" onClick={() => onDone(null)}>
          ✕
        </button>
      </header>

      <label className="field-label">Name</label>
      <input
        className="field-input"
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={() => name.trim() && name.trim() !== detail.collection.name && saveMeta(name, cover)}
      />

      <label className="field-label">Cover image</label>
      <div className="cover-picker">
        {cover ? (
          <>
            <MediaThumb name={cover} className="cover-thumb" />
            <button type="button" className="link-btn danger" onClick={() => saveMeta(name, null)}>
              Remove
            </button>
          </>
        ) : (
          <button type="button" className="rte-btn" onClick={chooseCover}>
            📎 Choose cover
          </button>
        )}
      </div>

      <label className="field-label">Attributes</label>
      <div className="attr-list">
        {attrs.map((attr, i) => (
          <div className="attr-row" key={attr.id}>
            {editingId === attr.id ? (
              <input
                className="attr-name field-input"
                value={editingName}
                autoFocus
                onChange={(e) => setEditingName(e.target.value)}
                onBlur={commitRename}
                onKeyDown={(e) => e.key === 'Enter' && commitRename()}
                {...NO_AUTO}
              />
            ) : (
              <button
                type="button"
                className="attr-name link-btn"
                title="Rename"
                onClick={() => {
                  setEditingId(attr.id);
                  setEditingName(attr.name);
                }}
              >
                {attr.name}
              </button>
            )}
            <select
              className="attr-type"
              value={attr.atype}
              onChange={(e) => changeType(attr, e.target.value as AttrType)}
            >
              {ATTR_TYPES.map((t) => (
                <option key={t} value={t}>
                  {ATTR_TYPE_LABELS[t]}
                </option>
              ))}
            </select>
            <label className="attr-key" title="Key / title attribute">
              <input
                type="radio"
                name="edit-key"
                checked={attr.is_key}
                onChange={() => chooseKey(attr.id)}
              />{' '}
              key
            </label>
            <div className="attr-actions">
              <button type="button" className="link-btn" disabled={i === 0} onClick={() => move(i, -1)} title="Move up">
                ↑
              </button>
              <button
                type="button"
                className="link-btn"
                disabled={i === attrs.length - 1}
                onClick={() => move(i, 1)}
                title="Move down"
              >
                ↓
              </button>
              <button
                type="button"
                className="link-btn danger"
                disabled={attrs.length <= 2}
                onClick={() => del(attr)}
                title="Delete attribute"
              >
                🗑
              </button>
            </div>
          </div>
        ))}
      </div>

      {adding ? (
        <div className="attr-row">
          <input
            className="attr-name field-input"
            value={newName}
            placeholder="New attribute name"
            autoFocus
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && confirmAdd()}
            {...NO_AUTO}
          />
          <select
            className="attr-type"
            value={newType}
            onChange={(e) => setNewType(e.target.value as AttrType)}
          >
            {ATTR_TYPES.map((t) => (
              <option key={t} value={t}>
                {ATTR_TYPE_LABELS[t]}
              </option>
            ))}
          </select>
          <div className="attr-actions">
            <button type="button" className="btn btn-primary" onClick={confirmAdd}>
              Add
            </button>
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                setAdding(false);
                setNewName('');
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="link-btn" onClick={() => setAdding(true)}>
          + Add attribute
        </button>
      )}
      {adding && noteCount > 0 && (
        <p className="form-hint">Existing notes will get this field empty.</p>
      )}

      {error && <p className="form-error">{error}</p>}

      <footer className="modal-footer">
        <button type="button" className="btn btn-primary" onClick={() => onDone(collectionId)}>
          Done
        </button>
      </footer>
    </>
  );
}

/** Attributes in their stored display order. */
function sortedAttrs(detail: CollectionDetail): Attribute[] {
  return [...detail.attributes].sort((a, b) => a.sort_order - b.sort_order);
}
