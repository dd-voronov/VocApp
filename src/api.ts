import { invoke } from '@tauri-apps/api/core';
import type {
  AttrType,
  Card,
  Collection,
  CollectionDeck,
  CollectionDetail,
  DeckLink,
  Glossary,
  Grade,
  EnrichExtras,
  ImportSummary,
  LookupResult,
  NewAttribute,
  NewCard,
  NoteDetail,
  NoteRow,
  NoteValue,
  Recipe,
  Stats,
} from './types';

// glossaries
export const listGlossaries = () => invoke<Glossary[]>('list_glossaries');
export const createGlossary = (name: string, sourceLang: string, targetLang: string, kind: string) =>
  invoke<number>('create_glossary', { name, sourceLang, targetLang, kind });
export const renameGlossary = (id: number, name: string) => invoke<void>('rename_glossary', { id, name });
export const deleteGlossary = (id: number) => invoke<void>('delete_glossary', { id });

// cards
export const listCards = (glossaryId: number) => invoke<Card[]>('list_cards', { glossaryId });
export const createCard = (card: NewCard) => invoke<number>('create_card', { card });
export const updateCard = (card: {
  id: number;
  term: string;
  translations: string[];
  definition: string | null;
  transcription: string | null;
  synonyms: string[];
  examples: string[];
  notes: string | null;
  content?: string | null;
}) => invoke<void>('update_card', { card });
export const deleteCard = (id: number) => invoke<void>('delete_card', { id });
export const resetCards = (ids: number[]) => invoke<void>('reset_cards', { ids });
export const resetDeck = (glossaryId: number, onlyDue: boolean) =>
  invoke<void>('reset_deck', { glossaryId, onlyDue });
export const setDeckPaused = (glossaryId: number, paused: boolean) =>
  invoke<void>('set_deck_paused', { glossaryId, paused });
export const deleteCards = (ids: number[]) => invoke<void>('delete_cards', { ids });
export const moveCard = (id: number, glossaryId: number) => invoke<void>('move_card', { id, glossaryId });
export const moveCards = (ids: number[], glossaryId: number) => invoke<void>('move_cards', { ids, glossaryId });
export const copyCards = (ids: number[], glossaryId: number) => invoke<void>('copy_cards', { ids, glossaryId });

// study
export const getDueCards = (glossaryIds: number[], limit: number) =>
  invoke<Card[]>('get_due_cards', { glossaryIds, limit });
export const getPracticeCards = (glossaryIds: number[], limit: number) =>
  invoke<Card[]>('get_practice_cards', { glossaryIds, limit });
export const gradeCard = (cardId: number, grade: Grade, mode: string, direction: string) =>
  invoke<Card>('grade_card', { cardId, grade, mode, direction });
export const startSession = (mode: string, direction: string, cardsTotal: number) =>
  invoke<number>('start_session', { mode, direction, cardsTotal });
export const finishSession = (sessionId: number, cardsCorrect: number) =>
  invoke<void>('finish_session', { sessionId, cardsCorrect });
export const getDueCount = () => invoke<number>('get_due_count');
export const getStats = () => invoke<Stats>('get_stats');

// settings
export const getSettings = () => invoke<Record<string, string>>('get_settings');
export const setSetting = (key: string, value: string) => invoke<void>('set_setting', { key, value });

// lookup & speech
export const lookup = (text: string, sourceLang: string, targetLang: string) =>
  invoke<LookupResult>('lookup', { text, sourceLang, targetLang });
export const enrichIpa = (word: string, lang: string) =>
  invoke<string | null>('enrich_ipa', { word, lang });
export const enrichExtras = (
  word: string,
  lang: string,
  needDefinitions: boolean,
  needSynonyms: boolean,
  needExamples: boolean,
) => invoke<EnrichExtras>('enrich_extras', { word, lang, needDefinitions, needSynonyms, needExamples });
export const speak = (text: string, lang: string) => invoke<void>('speak', { text, lang });

// selection & permissions
export const checkAccessibility = () => invoke<boolean>('check_accessibility');
export const requestAccessibility = () => invoke<boolean>('request_accessibility');

// app control
export const updateHotkeys = (toggle: string, save: string, swap: string) =>
  invoke<void>('update_hotkeys', { toggle, save, swap });
export const hidePopup = () => invoke<void>('hide_popup');
export const resizePopup = (width: number, height: number) =>
  invoke<void>('resize_popup', { width, height });
export const openMain = (tab: string) => invoke<void>('open_main', { tab });
export const getAutostart = () => invoke<boolean>('get_autostart');
export const setAutostart = (enabled: boolean) => invoke<void>('set_autostart', { enabled });
export const openMirrorFolder = () => invoke<void>('open_mirror_folder');

// data location (relocatable storage root)
export type DataLocation = { path: string; is_default: boolean; default_path: string };
export const getDataLocation = () => invoke<DataLocation>('get_data_location');
export const setDataLocation = (dest: string) => invoke<void>('set_data_location', { dest });
export const revealDataLocation = () => invoke<void>('reveal_data_location');
export const relaunchApp = () => invoke<void>('relaunch');

// media & import
export const getMediaDir = () => invoke<string>('get_media_dir');
export const saveMedia = (dataB64: string, ext: string) =>
  invoke<string>('save_media', { dataB64, ext });
export const saveMediaFromPath = (path: string) =>
  invoke<string>('save_media_from_path', { path });
export const importAnkiDeck = (apkgPath: string) =>
  invoke<ImportSummary>('import_anki_deck', { apkgPath });
export const importCollectionFolder = (path: string) =>
  invoke<{ name: string; notes: number; media: number }>('import_collection_folder', { path });
export const exportQuizpack = (id: number, destZip: string) =>
  invoke<{ path: string; items: number }>('export_quizpack', { id, destZip });

// collections
export const listCollections = () => invoke<Collection[]>('list_collections');
export const getCollection = (id: number) => invoke<CollectionDetail>('get_collection', { id });
export const createCollection = (name: string, coverMedia: string | null, attributes: NewAttribute[]) =>
  invoke<number>('create_collection', { name, coverMedia, attributes });
export const updateCollectionMeta = (id: number, name: string, coverMedia: string | null) =>
  invoke<void>('update_collection_meta', { id, name, coverMedia });
export const deleteCollection = (id: number) => invoke<void>('delete_collection', { id });
export const duplicateCollection = (id: number) => invoke<number>('duplicate_collection', { id });

// attributes
export const addAttribute = (collectionId: number, name: string, atype: AttrType) =>
  invoke<number>('add_attribute', { collectionId, name, atype });
export const renameAttribute = (id: number, name: string) =>
  invoke<void>('rename_attribute', { id, name });
export const reorderAttributes = (orderedIds: number[]) =>
  invoke<void>('reorder_attributes', { orderedIds });
export const setKeyAttribute = (collectionId: number, attributeId: number) =>
  invoke<void>('set_key_attribute', { collectionId, attributeId });
export const changeAttributeType = (id: number, atype: AttrType) =>
  invoke<void>('change_attribute_type', { id, atype });
export const deleteAttribute = (id: number) => invoke<void>('delete_attribute', { id });

// notes
export const listNotes = (collectionId: number) => invoke<NoteRow[]>('list_notes', { collectionId });
export const getNote = (id: number) => invoke<NoteDetail>('get_note', { id });
export const createNote = (collectionId: number, values: NoteValue[]) =>
  invoke<number>('create_note', { collectionId, values });
export const updateNote = (id: number, values: NoteValue[]) =>
  invoke<void>('update_note', { id, values });
export const deleteNote = (id: number) => invoke<void>('delete_note', { id });

// make-a-deck-from-collection
export const makeDeckFromCollection = (
  collectionId: number,
  name: string,
  kind: 'frontback' | 'cloze',
  recipe: Recipe,
) => invoke<number>('make_deck_from_collection', { collectionId, name, kind, recipe });
export const updateDeckRecipe = (deckId: number, kind: 'frontback' | 'cloze', recipe: Recipe) =>
  invoke<void>('update_deck_recipe', { deckId, kind, recipe });
export const syncDeck = (deckId: number) => invoke<number>('sync_deck', { deckId });
export const detachDeck = (deckId: number) => invoke<void>('detach_deck', { deckId });
export const getDeckLink = (deckId: number) => invoke<DeckLink | null>('get_deck_link', { deckId });
export const listCollectionDecks = (collectionId: number) =>
  invoke<CollectionDeck[]>('list_collection_decks', { collectionId });
