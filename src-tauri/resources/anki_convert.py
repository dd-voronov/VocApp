#!/usr/bin/env python3
"""anki_convert.py — convert an Anki .apkg deck into a JSON + media bundle.

Usage:
    python3 anki_convert.py <input.apkg> <output_dir>

Uses the official ``anki`` PyPI package (Anki's headless core library), so
every apkg flavour (legacy anki2, anki21, zstd-compressed anki21b) and media
extraction is handled by Anki's own importer.

Behavior:
  * Creates <output_dir> (and <output_dir>/media/).
  * Imports the apkg into a temporary empty collection.
  * Walks all notes and emits <output_dir>/cards.json:

        {
          "deck_name": "...",
          "notes": [
            {"type": "frontback", "front": "<html>", "back": "<html>",
             "tags": [...]},
            {"type": "cloze", "text": "<html with cloze spans>",
             "tags": [...]},
            ...
          ]
        }

    HTML processing applied to every field:
      - ``[sound:FILE]``            -> ``<audio data-media="FILE"></audio>``
      - ``<img src="FILE" ...>``    -> ``<img data-media="FILE">``
      - cloze ``{{cN::text::hint}}``-> ``<span class="cloze" data-idx="N">text</span>``
        (hint dropped; cloze notes only)
      - ``<script>``/``<style>`` blocks and ``javascript:`` URLs stripped.

  * Copies every media file referenced by an emitted note into
    <output_dir>/media/ (original filenames kept; missing files skipped
    silently but counted).

Prints one final JSON line to stdout:
    {"ok": true, "notes": N, "media": M, "deck_name": "..."}
or on any failure:
    {"ok": false, "error": "..."}
Exit code 0 on success, 1 on failure.

Requires: Python 3.9+ and the ``anki`` package (tested with anki 25.9.5).
"""

import argparse
import html as html_mod
import json
import os
import re
import shutil
import sys
import tempfile

MODEL_CLOZE = 1

# --- regexes -----------------------------------------------------------------

SOUND_RE = re.compile(r"\[sound:([^\]]+)\]")
IMG_RE = re.compile(r"<img\b[^>]*?>", re.IGNORECASE | re.DOTALL)
IMG_SRC_RE = re.compile(
    r"""src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))""", re.IGNORECASE
)
CLOZE_RE = re.compile(r"\{\{c(\d+)::(.*?)(?:::(.*?))?\}\}", re.DOTALL)
CLOZE_DETECT_RE = re.compile(r"\{\{c\d+::")
SCRIPT_STYLE_RE = re.compile(
    r"<(script|style)\b[^>]*>.*?</\1\s*>", re.IGNORECASE | re.DOTALL
)
# Unclosed script/style openers left over after block removal.
SCRIPT_STYLE_TAG_RE = re.compile(r"</?\s*(?:script|style)\b[^>]*>", re.IGNORECASE)
JS_URL_RE = re.compile(
    r"""(href|src|action|formaction|xlink:href)\s*=\s*(["']?)\s*javascript:[^"'\s>]*\2""",
    re.IGNORECASE,
)
ON_ATTR_RE = re.compile(
    r"""\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)""", re.IGNORECASE
)


# --- HTML processing ---------------------------------------------------------

def sanitize(text: str) -> str:
    """Basic sanitation: drop <script>/<style> blocks, javascript: URLs,
    and inline on* event handlers."""
    text = SCRIPT_STYLE_RE.sub("", text)
    text = SCRIPT_STYLE_TAG_RE.sub("", text)
    text = JS_URL_RE.sub(r'\1=\2\2', text)
    text = ON_ATTR_RE.sub("", text)
    return text


def rewrite_media(text: str, media_names: set) -> str:
    """Rewrite [sound:...] and <img src=...> to data-media elements,
    recording every referenced media filename in *media_names*."""

    def sound_sub(m):
        fname = html_mod.unescape(m.group(1)).strip()
        media_names.add(fname)
        return '<audio data-media="{}"></audio>'.format(html_mod.escape(fname, quote=True))

    text = SOUND_RE.sub(sound_sub, text)

    def img_sub(m):
        tag = m.group(0)
        srcm = IMG_SRC_RE.search(tag)
        if not srcm:
            return ""  # img with no src is useless; drop it
        src = next(g for g in srcm.groups() if g is not None)
        fname = html_mod.unescape(src).strip()
        if not fname or fname.lower().startswith(("http:", "https:", "data:", "javascript:")):
            return ""  # only local media files matter
        media_names.add(fname)
        return '<img data-media="{}">'.format(html_mod.escape(fname, quote=True))

    return IMG_RE.sub(img_sub, text)


def rewrite_cloze(text: str) -> str:
    """{{cN::content::hint}} / {{cN::content}} ->
    <span class="cloze" data-c="N">content</span> (hint dropped).

    `data-c` is the group number the whole app uses: each distinct N becomes its
    own card (blank N hidden, the rest shown), matching Anki's own c1/c2/… cards.
    """

    def sub(m):
        return '<span class="cloze" data-c="{}">{}</span>'.format(m.group(1), m.group(2))

    return CLOZE_RE.sub(sub, text)


def process_field(text: str, media_names: set, is_cloze: bool) -> str:
    text = sanitize(text)
    text = rewrite_media(text, media_names)
    if is_cloze:
        text = rewrite_cloze(text)
    return text


# --- import (version-defensive) ----------------------------------------------

def import_apkg(col, apkg_path: str):
    """Import *apkg_path* into *col*, trying the current API first and
    falling back to older signatures."""
    # 1. Modern API (anki >= 2.1.55 / 23.x / 24.x / 25.x): request proto.
    try:
        try:
            from anki.collection import ImportAnkiPackageRequest
        except ImportError:
            from anki.import_export_pb2 import ImportAnkiPackageRequest  # type: ignore
        request = ImportAnkiPackageRequest(package_path=apkg_path)
        try:
            from anki.collection import ImportAnkiPackageOptions
        except ImportError:
            try:
                from anki.import_export_pb2 import ImportAnkiPackageOptions  # type: ignore
            except ImportError:
                ImportAnkiPackageOptions = None  # type: ignore
        if ImportAnkiPackageOptions is not None:
            request.options.CopyFrom(
                ImportAnkiPackageOptions(
                    merge_notetypes=True,
                    update_notes=1,   # ..._UPDATE_CONDITION_ALWAYS
                    update_notetypes=1,
                    with_scheduling=False,
                )
            )
        col.import_anki_package(request)
        return
    except (ImportError, TypeError, AttributeError):
        pass

    # 2. Older convenience wrapper: import_anki_package(path: str).
    try:
        col.import_anki_package(apkg_path)
        return
    except (TypeError, AttributeError):
        pass

    # 3. Legacy importer (anki <= 2.1.54).
    from anki.importing.apkg import AnkiPackageImporter  # type: ignore

    imp = AnkiPackageImporter(col, apkg_path)
    imp.run()


# --- main --------------------------------------------------------------------

def deck_display_name(col, fallback: str) -> str:
    """Name of the top imported deck (largest non-default root deck by note
    count), falling back to the apkg filename stem."""
    best_name, best_count = None, -1
    for entry in col.decks.all_names_and_ids():
        if entry.name == "Default" or entry.id == 1:
            # Skip the default deck unless it actually received the cards.
            if not col.decks.card_count(entry.id, include_subdecks=True):
                continue
        root = entry.name.split("::", 1)[0]
        if root == "Default" and best_name:
            continue
        try:
            count = col.decks.card_count(entry.id, include_subdecks=True)
        except Exception:
            count = 0
        if count > best_count:
            best_name, best_count = root, count
    return best_name or fallback


def convert(apkg_path: str, output_dir: str) -> dict:
    from anki.collection import Collection

    os.makedirs(output_dir, exist_ok=True)
    media_out = os.path.join(output_dir, "media")
    os.makedirs(media_out, exist_ok=True)

    deck_fallback = os.path.splitext(os.path.basename(apkg_path))[0]

    with tempfile.TemporaryDirectory() as tmpdir:
        col = Collection(os.path.join(tmpdir, "collection.anki2"))
        try:
            import_apkg(col, os.path.abspath(apkg_path))

            notes_out = []
            media_names = set()

            for nid in col.find_notes(""):
                note = col.get_note(nid)
                try:
                    notetype = note.note_type()
                except AttributeError:  # very old API
                    notetype = col.models.get(note.mid)
                nt = notetype or {}
                values_raw = list(note.fields)
                # Ordered field names come from the note type; fall back if absent.
                field_names = [
                    (f.get("name") or "Field {}".format(i + 1))
                    for i, f in enumerate(nt.get("flds", []))
                ]
                if len(field_names) < len(values_raw):
                    field_names += [
                        "Field {}".format(i + 1)
                        for i in range(len(field_names), len(values_raw))
                    ]
                is_cloze = nt.get("type") == MODEL_CLOZE or any(
                    CLOZE_DETECT_RE.search(f) for f in values_raw
                )
                processed = [process_field(f, media_names, is_cloze) for f in values_raw]
                tags = [t for t in note.tags if t]

                if is_cloze:
                    # Cloze note → a cloze deck. The field(s) carrying cloze spans
                    # are joined; each {{cN::}} becomes its own card downstream.
                    cloze_fields = [
                        p for p, raw in zip(processed, values_raw)
                        if CLOZE_DETECT_RE.search(raw)
                    ] or processed[:1]
                    notes_out.append({
                        "type": "cloze",
                        "text": "<br>".join(cloze_fields),
                        "tags": tags,
                    })
                else:
                    # Everything else → a Collection of Notes: preserve the note
                    # type, its ordered field names, and per-note field values.
                    notes_out.append({
                        "type": "structured",
                        "notetype": nt.get("name") or "Imported",
                        "fields": field_names[: len(processed)],
                        "values": processed,
                        "tags": tags,
                    })

            deck_name = deck_display_name(col, deck_fallback)

            media_dir = col.media.dir()
            copied = 0
            missing = 0
            for fname in sorted(media_names):
                # Media filenames are flat in Anki; guard against path tricks.
                base = os.path.basename(fname.replace("\\", "/"))
                src = os.path.join(media_dir, base)
                if os.path.isfile(src):
                    shutil.copy2(src, os.path.join(media_out, base))
                    copied += 1
                else:
                    missing += 1
        finally:
            col.close()

    cards = {"deck_name": deck_name, "notes": notes_out}
    with open(os.path.join(output_dir, "cards.json"), "w", encoding="utf-8") as fh:
        json.dump(cards, fh, ensure_ascii=False, indent=2)

    return {
        "ok": True,
        "notes": len(notes_out),
        "media": copied,
        "deck_name": deck_name,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Convert an Anki .apkg deck to a JSON + media bundle."
    )
    parser.add_argument("input", help="path to the input .apkg file")
    parser.add_argument("output_dir", help="directory to write cards.json and media/")
    args = parser.parse_args()

    try:
        if not os.path.isfile(args.input):
            raise FileNotFoundError("input file not found: {}".format(args.input))
        result = convert(args.input, args.output_dir)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except Exception as exc:  # noqa: BLE001 — contract: report any failure as JSON
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    sys.exit(main())
