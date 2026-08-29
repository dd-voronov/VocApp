export type DeckKind = 'translation' | 'explanation' | 'frontback' | 'cloze' | 'image';

export const DECK_KIND_LABELS: Record<DeckKind, string> = {
  translation: 'Translation',
  explanation: 'Explanation',
  frontback: 'Front → Back',
  cloze: 'Cloze',
  image: 'Image',
};

/// content JSON payloads for the rich deck kinds
export interface FrontBackContent {
  front: string;
  back: string;
  /** Reveal-time supporting detail, for cards derived from a Note (optional). */
  context?: string;
}
export interface ClozeContent {
  text: string;
  /** Which cloze group this card hides (null/absent = single-group, reveal all together). */
  group?: number | null;
  /** Reveal-time supporting detail, for cards derived from a Note (optional). */
  context?: string;
}
export interface Sticker {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface ImageContent {
  image: string; // media file name
  stickers: Sticker[];
  mode: 'hide-one' | 'hide-all';
  target: number[]; // sticker indices revealed on flip
}

export interface ImportSummary {
  decks: string[];
  collections: string[];
  cards: number;
  notes: number;
  media: number;
}

export interface Glossary {
  id: number;
  name: string;
  source_lang: string;
  target_lang: string;
  kind: DeckKind;
  created_at: string;
  total_cards: number;
  new_cards: number;
  learning_cards: number;
  learned_cards: number;
  due_cards: number;
  paused: boolean;
  last_card_added_at: string | null;
}

export interface Card {
  id: number;
  glossary_id: number;
  term: string;
  translations: string[];
  definition: string | null;
  transcription: string | null;
  synonyms: string[];
  examples: string[];
  notes: string | null;
  created_at: string;
  status: 'new' | 'learning' | 'learned';
  ease: number;
  interval_days: number;
  due_at: string | null;
  last_reviewed_at: string | null;
  correct_count: number;
  wrong_count: number;
  learned_at: string | null;
  content: string | null;
}

export interface NewCard {
  glossary_id: number;
  term: string;
  translations: string[];
  definition: string | null;
  transcription: string | null;
  synonyms: string[];
  examples: string[];
  notes: string | null;
  content?: string | null;
}

export interface TransCandidate {
  text: string;
  back_translations: string[];
  frequency: number;
}

export interface PosTranslations {
  pos: string;
  candidates: TransCandidate[];
}

export interface DefEntry {
  text: string;
  example: string | null;
}

export interface PosDefinitions {
  pos: string;
  entries: DefEntry[];
}

export interface PosSynonyms {
  pos: string;
  words: string[];
}

export interface EnrichExtras {
  definitions: PosDefinitions[];
  synonyms: PosSynonyms[];
  examples: string[];
}

export interface LookupResult {
  term: string;
  detected_lang: string;
  target_lang: string;
  translation: string;
  transcription: string | null;
  transliteration: string | null;
  translations: PosTranslations[];
  definitions: PosDefinitions[];
  synonyms: PosSynonyms[];
  examples: string[];
  sources: string[];
}

export interface DayCount {
  date: string;
  count: number;
}

export interface Stats {
  streak_days: number;
  reviews_per_day: DayCount[];
  learned_this_month: number;
  learned_this_year: number;
  learned_all_time: number;
  total_cards: number;
  due_now: number;
}

export type StudyMode = 'flip' | 'type' | 'choice' | 'listening' | 'mixed';
export type Direction = 'forward' | 'reverse' | 'mixed';
/// Answer grade: again = didn't know (path restarts), hard = hardly knew
/// (schedule held as-is), good = knew it (interval advances).
export type Grade = 'again' | 'hard' | 'good';

// ---------------- Collections / Notes ----------------

export type AttrType = 'text' | 'longtext' | 'image' | 'audio' | 'number' | 'link';

export const ATTR_TYPE_LABELS: Record<AttrType, string> = {
  text: 'Text',
  longtext: 'Long text',
  image: 'Image',
  audio: 'Audio',
  number: 'Number',
  link: 'Link',
};

/** Text-family types are freely interconvertible (stored as strings). */
export const TEXT_FAMILY: AttrType[] = ['text', 'longtext', 'number', 'link'];
export const isMediaType = (t: AttrType) => t === 'image' || t === 'audio';

export interface Collection {
  id: number;
  name: string;
  cover_media: string | null;
  created_at: string;
  note_count: number;
  attr_count: number;
}

export interface Attribute {
  id: number;
  collection_id: number;
  name: string;
  atype: AttrType;
  is_key: boolean;
  sort_order: number;
}

export interface CollectionDetail {
  collection: Collection;
  attributes: Attribute[];
}

/** New-attribute payload — nested in create_collection, so fields are snake_case (serde). */
export interface NewAttribute {
  name: string;
  atype: AttrType;
  is_key: boolean;
}

/** Note value — nested in create/update_note payloads, so fields are snake_case (serde). */
export interface NoteValue {
  attribute_id: number;
  value: string;
}

export interface NoteRow {
  id: number;
  title: string;
  thumb: string | null;
  filled: number;
  total: number;
  created_at: string;
}

export interface NoteDetail {
  id: number;
  collection_id: number;
  created_at: string;
  values: NoteValue[];
}

/** Which attributes map to each card side. Snake fields (serde). */
export interface Recipe {
  front: number[];
  back: number[];
  context: number[];
}

export interface DeckLink {
  collection_id: number;
  collection_name: string;
  recipe: Recipe;
}

export interface CollectionDeck {
  id: number;
  name: string;
  kind: string;
  card_count: number;
}

export const LANGS: { code: string; name: string }[] = [
  { code: 'en', name: 'English' },
  { code: 'ru', name: 'Russian' },
  { code: 'es', name: 'Spanish' },
  { code: 'fr', name: 'French' },
  { code: 'de', name: 'German' },
  { code: 'it', name: 'Italian' },
  { code: 'pt', name: 'Portuguese' },
  { code: 'ca', name: 'Catalan' },
  { code: 'uk', name: 'Ukrainian' },
];

export function langName(code: string): string {
  return LANGS.find((l) => l.code === code)?.name ?? code;
}
