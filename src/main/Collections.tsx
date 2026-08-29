import { useCallback, useEffect, useState } from 'react';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { listen } from '@tauri-apps/api/event';
import * as api from '../api';
import type { Collection, CollectionDeck, CollectionDetail, NoteRow } from '../types';
import { MediaThumb, NO_AUTO } from './collections/fields';
import SchemaEditor from './collections/SchemaEditor';
import NoteEditor from './collections/NoteEditor';
import MakeDeckDialog from './collections/MakeDeckDialog';

type SchemaTarget = { collectionId: number | null } | null;
type NoteTarget = { noteId: number | null } | null;

export default function Collections() {
  const [collections, setCollections] = useState<Collection[]>([]);
  const [openId, setOpenId] = useState<number | null>(null); // a collection's notes view
  const [detail, setDetail] = useState<CollectionDetail | null>(null);
  const [notes, setNotes] = useState<NoteRow[]>([]);
  const [decks, setDecks] = useState<CollectionDeck[]>([]);
  const [query, setQuery] = useState('');

  const [schemaTarget, setSchemaTarget] = useState<SchemaTarget>(null);
  const [noteTarget, setNoteTarget] = useState<NoteTarget>(null);
  const [makingDeck, setMakingDeck] = useState<CollectionDetail | null>(null);
  const [editTarget, setEditTarget] = useState<{ id: number; name: string; kind: 'frontback' | 'cloze'; recipe: import('../types').Recipe } | null>(null);
  const [banner, setBanner] = useState('');
  const [importing, setImporting] = useState('');

  const reloadList = useCallback(() => {
    api.listCollections().then(setCollections);
  }, []);

  const reloadOpen = useCallback((id: number) => {
    return Promise.all([api.getCollection(id), api.listNotes(id), api.listCollectionDecks(id)]).then(
      ([d, n, dk]) => {
        setDetail(d);
        setNotes(n);
        setDecks(dk);
      },
    );
  }, []);

  useEffect(() => {
    reloadList();
  }, [reloadList]);

  useEffect(() => {
    if (openId !== null) reloadOpen(openId);
  }, [openId, reloadOpen]);

  useEffect(() => {
    let un: (() => void) | undefined;
    listen<string>('import-progress', (e) => setImporting(e.payload)).then((u) => (un = u));
    return () => un?.();
  }, []);

  async function importAnki() {
    const picked = await openDialog({ multiple: false, filters: [{ name: 'Anki deck', extensions: ['apkg'] }] });
    if (typeof picked !== 'string') return;
    setBanner('');
    setImporting('Importing…');
    try {
      const s = await api.importAnkiDeck(picked);
      const parts: string[] = [];
      if (s.collections.length)
        parts.push(`${s.notes} notes → ${s.collections.length} collection${s.collections.length > 1 ? 's' : ''} (${s.collections.join(', ')})`);
      if (s.decks.length) parts.push(`${s.cards} cloze cards → the “${s.decks.join(', ')}” deck (in the Decks tab)`);
      setBanner(
        parts.length
          ? `Imported ${parts.join('; ')} · ${s.media} media files.`
          : 'Nothing importable was found in that file.',
      );
      reloadList();
    } catch (e) {
      setBanner(String(e));
    } finally {
      setImporting('');
    }
  }

  async function importFolder() {
    const picked = await openDialog({ directory: true, multiple: false });
    if (typeof picked !== 'string') return;
    setBanner('');
    setImporting('Importing…');
    try {
      const s = await api.importCollectionFolder(picked);
      setBanner(`Imported “${s.name}”: ${s.notes} notes · ${s.media} media files.`);
      reloadList();
    } catch (e) {
      setBanner(String(e));
    } finally {
      setImporting('');
    }
  }

  // ---- landing (grid of collections) ----
  function Landing() {
    return (
      <div className="collections-landing">
        <div className="collections-head">
          <h2>Collections</h2>
          <span style={{ flex: 1 }} />
          <button className="btn" onClick={importFolder} disabled={!!importing}
            title="Import a collection folder (collection.json + notes.csv + assets/) — e.g. one produced by the create-quiz-collection skill">
            {importing ? importing : '⤓ Import folder'}
          </button>
          <button className="btn" onClick={importAnki} disabled={!!importing}
            title="Import an Anki .apkg — multi-field note types become Collections, cloze notes become a cloze deck">
            {importing ? importing : '⤓ Import Anki'}
          </button>
          <button className="btn btn-primary" onClick={() => setSchemaTarget({ collectionId: null })}>
            + New collection
          </button>
        </div>
        {banner && <div className="info-banner" onClick={() => setBanner('')}>{banner}</div>}
        {collections.length === 0 ? (
          <div className="empty-hint">
            No collections yet. A collection is a set of multi-field Notes (e.g. Countries →
            Name · Capital · Population · Flag). Create one, add Notes, then “Make a deck” to study it.
          </div>
        ) : (
          <div className="collection-grid">
            {collections.map((c) => (
              <div className="collection-card" key={c.id}>
                <div className="collection-cover" onClick={() => setOpenId(c.id)}>
                  {c.cover_media ? <MediaThumb name={c.cover_media} className="cover-img" /> : <span className="cover-placeholder">🗂️</span>}
                </div>
                <div className="collection-body">
                  <div className="collection-name" onClick={() => setOpenId(c.id)}>{c.name}</div>
                  <div className="collection-meta">{c.note_count} notes · {c.attr_count} fields</div>
                  <div className="collection-actions">
                    <button className="link-btn" onClick={() => setOpenId(c.id)}>Open</button>
                    <button
                      className="link-btn"
                      onClick={async () => setMakingDeck(await api.getCollection(c.id))}
                    >
                      Make deck
                    </button>
                    <button className="link-btn" onClick={() => setSchemaTarget({ collectionId: c.id })}>Schema</button>
                    <button
                      className="link-btn"
                      onClick={async () => {
                        await api.duplicateCollection(c.id);
                        reloadList();
                      }}
                    >
                      Duplicate
                    </button>
                    <button
                      className="link-btn danger"
                      onClick={async () => {
                        const ok = window.confirm(
                          `Delete collection “${c.name}”?\n\nIts Notes are deleted. Any decks made from it are ` +
                            `detached (they survive as standalone decks with their SRS progress).`,
                        );
                        if (!ok) return;
                        await api.deleteCollection(c.id);
                        reloadList();
                      }}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  // ---- one collection's notes ----
  // QuizApp package export is only offered for collections whose schema is
  // exactly the QuizApp role structure (the only packageable shape today).
  // TODO: relax/remove this check when more structures (or a role-mapping UI)
  // are supported — for now hiding the button avoids ambiguity.
  const QUIZPACK_COLUMNS = ['title', 'front_text', 'front_image', 'back_text', 'back_image', 'name_ru', 'name_en', 'name_es'];
  function isQuizpackShaped(d: CollectionDetail) {
    const names = new Set(d.attributes.map((a) => a.name));
    return QUIZPACK_COLUMNS.every((c) => names.has(c));
  }

  async function buildQuizpack(d: CollectionDetail) {
    setBanner('');
    try {
      const dest = await saveDialog({
        defaultPath: `${d.collection.name}.quizpack.zip`,
        filters: [{ name: 'QuizApp package', extensions: ['zip'] }],
      });
      if (typeof dest !== 'string') return;
      const s = await api.exportQuizpack(d.collection.id, dest);
      setBanner(`QuizApp package built: ${s.items} items → ${s.path}. AirDrop it to the iPad and open in QuizApp.`);
    } catch (e) {
      setBanner(String(e));
    }
  }

  function NotesView({ d }: { d: CollectionDetail }) {
    const filtered = notes.filter((n) => n.title.toLowerCase().includes(query.toLowerCase()));
    return (
      <div className="notes-view">
        <div className="notes-head">
          <button className="link-btn" onClick={() => { setOpenId(null); setDetail(null); setQuery(''); }}>← Collections</button>
          <h2>{d.collection.name}</h2>
          <span className="muted">{d.collection.note_count} notes · {d.collection.attr_count} fields</span>
          {/* Schema editing is maintenance, not a headline action — a mini
              button riding along with the collection meta. */}
          <button className="link-btn" onClick={() => setSchemaTarget({ collectionId: d.collection.id })}
            title="Edit the collection's attributes">
            ✎ Schema
          </button>
          <span style={{ flex: 1 }} />
          {isQuizpackShaped(d) && (
            <button className="btn" onClick={() => buildQuizpack(d)}
              title="Build a .quizpack.zip for the QuizApp iPad game (AirDrop it to the iPad)">
              → QuizApp
            </button>
          )}
          <button className="btn" onClick={() => setMakingDeck(d)}>📚 Make deck</button>
        </div>
        {banner && <div className="info-banner" onClick={() => setBanner('')}>{banner}</div>}

        {decks.length > 0 && (
          <div className="linked-decks">
            <div className="linked-decks-title">Decks from this collection</div>
            {decks.map((dk) => (
              <div className="linked-deck-row" key={dk.id}>
                <span className="linked-deck-name">📚 {dk.name}</span>
                <span className="muted">{dk.card_count} cards · {dk.kind === 'cloze' ? 'Cloze' : 'Front-Back'}</span>
                <span style={{ flex: 1 }} />
                <button
                  className="link-btn"
                  onClick={async () => {
                    const link = await api.getDeckLink(dk.id);
                    if (!link || !detail) return;
                    setEditTarget({ id: dk.id, name: dk.name, kind: dk.kind === 'cloze' ? 'cloze' : 'frontback', recipe: link.recipe });
                    setMakingDeck(detail);
                  }}
                >
                  Edit mapping
                </button>
                <button
                  className="link-btn danger"
                  onClick={async () => {
                    const ok = window.confirm(
                      `Detach “${dk.name}” from this collection?\n\nThe deck keeps its cards and SRS progress but stops syncing with the collection.`,
                    );
                    if (!ok) return;
                    await api.detachDeck(dk.id);
                    if (openId !== null) reloadOpen(openId);
                  }}
                >
                  Detach
                </button>
              </div>
            ))}
          </div>
        )}

        {/* The primary CTA lives with the table it acts on, flush right. */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 14 }}>
          <input
            className="field-input notes-search"
            style={{ marginBottom: 0 }}
            placeholder="Search by title…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            {...NO_AUTO}
          />
          <span style={{ flex: 1 }} />
          <button className="btn btn-primary" onClick={() => setNoteTarget({ noteId: null })}>+ New note</button>
        </div>
        {filtered.length === 0 ? (
          <div className="empty-hint">No notes{query ? ' match your search' : ' yet'}.</div>
        ) : (
          <div className="note-list">
            {filtered.map((n) => (
              <div className="note-row" key={n.id} onClick={() => setNoteTarget({ noteId: n.id })}>
                <div className="note-row-thumb">
                  {n.thumb ? <MediaThumb name={n.thumb} className="note-thumb" /> : <span className="note-thumb-ph">📝</span>}
                </div>
                <div className="note-row-title">{n.title}</div>
                <div className={`note-row-fill ${n.filled < n.total ? 'partial' : 'full'}`}>
                  {n.filled}/{n.total} filled
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  // The Note editor takes over the whole tab (not a modal overlay).
  if (noteTarget && detail) {
    return (
      <div className="collections-tab">
        <NoteEditor
          collection={detail}
          noteId={noteTarget.noteId}
          onDone={() => {
            setNoteTarget(null);
            if (openId !== null) reloadOpen(openId);
            reloadList();
          }}
        />
      </div>
    );
  }

  return (
    <div className="collections-tab">
      {/* Called as functions, not <Landing/>/<NotesView/> element types: these
          are defined inside Collections, so instantiating them as components
          gives them a new identity each render and remounts the subtree (the
          search input would lose focus on every keystroke). Inline calls keep a
          stable tree. (Longer-term: hoist these to module scope — see R1.) */}
      {openId !== null && detail ? NotesView({ d: detail }) : Landing()}

      {schemaTarget && (
        <SchemaEditor
          collectionId={schemaTarget.collectionId}
          onDone={(savedId) => {
            setSchemaTarget(null);
            reloadList();
            if (openId !== null) reloadOpen(openId);
            if (savedId !== null && schemaTarget.collectionId === null) {
              // opening a freshly-created collection lands you in its notes view
              setOpenId(savedId);
            }
          }}
        />
      )}

      {makingDeck && (
        <MakeDeckDialog
          collection={makingDeck}
          deck={editTarget ?? undefined}
          onClose={() => {
            setMakingDeck(null);
            setEditTarget(null);
          }}
          onCreated={() => {
            const wasEditing = editTarget !== null;
            setMakingDeck(null);
            setEditTarget(null);
            setBanner(
              wasEditing
                ? 'Deck mapping updated — its cards were rebuilt.'
                : 'Deck created — it’s listed below and in the Decks tab, and stays linked until you detach it.',
            );
            if (openId !== null) reloadOpen(openId);
          }}
        />
      )}
    </div>
  );
}
