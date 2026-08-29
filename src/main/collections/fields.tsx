import { useEffect, useRef, useState } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import * as api from '../../api';
import { mediaUrl, saveBlob, serializeHtml } from '../../media';
import type { Attribute, AttrType } from '../../types';
import RichTextEditor from '../../components/RichTextEditor';
import Lightbox from '../../components/Lightbox';

/** Suppress macOS/browser autocomplete, autocorrect, autocapitalize, spellcheck. */
export const NO_AUTO = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
} as const;

/** A media value is `filename` optionally suffixed `?w=<px>` (image display width). */
export function parseMedia(value: string): { name: string; width?: number } {
  const i = (value ?? '').indexOf('?w=');
  if (i < 0) return { name: value ?? '' };
  const w = parseInt(value.slice(i + 3), 10);
  return { name: value.slice(0, i), width: Number.isFinite(w) ? w : undefined };
}
export function buildMedia(name: string, width?: number): string {
  return width && width > 0 ? `${name}?w=${Math.round(width)}` : name;
}

/**
 * Render one attribute value to display HTML. Mirrors the Rust `render_value`
 * used when materializing cards, so previews match the real card faces.
 * (Media <img>/<audio> still need `hydrateMedia` to resolve `data-media`.)
 */
const htmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const attrEscape = (s: string) => htmlEscape(s).replace(/"/g, '&quot;');

// Mirrors Rust `render_value` (collections.rs) so previews match materialized cards.
export function renderValueHtml(atype: AttrType, value: string): string {
  const v = (value ?? '').trim();
  if (!v) return '';
  switch (atype) {
    case 'image': {
      const { name, width } = parseMedia(v);
      const style = width ? `width:${width}px;max-width:100%` : 'max-width:100%';
      return `<img data-media="${attrEscape(name)}" style="${style}">`;
    }
    case 'audio':
      return `<audio data-media="${attrEscape(v)}" controls preload="metadata"></audio>`;
    case 'link': {
      const safe = v.startsWith('http://') || v.startsWith('https://') || v.startsWith('mailto:');
      return safe ? `<a href="${attrEscape(v)}">${htmlEscape(v)}</a>` : htmlEscape(v);
    }
    case 'number':
    case 'text':
      return htmlEscape(value); // plain — never interpreted as markup
    default:
      return value; // longtext: rich HTML from our editor
  }
}

/** Async-resolved <img> for a media filename (tolerates a `?w=` suffix). */
export function MediaThumb({ name, className }: { name: string; className?: string }) {
  const file = parseMedia(name).name;
  const [url, setUrl] = useState('');
  useEffect(() => {
    let live = true;
    mediaUrl(file).then((u) => live && setUrl(u));
    return () => {
      live = false;
    };
  }, [file]);
  if (!url) return null;
  return <img className={className} src={url} alt="" />;
}

function AudioPlayer({ name }: { name: string }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let live = true;
    mediaUrl(name).then((u) => live && setUrl(u));
    return () => {
      live = false;
    };
  }, [name]);
  if (!url) return null;
  return <audio src={url} controls preload="metadata" />;
}

const SIZE_PRESETS = [25, 50, 75, 90, 100];

/** Pick / paste / drop an image (with resize) or audio; stores into the media dir. */
function MediaPicker({
  kind,
  value,
  onChange,
}: {
  kind: 'image' | 'audio';
  value: string;
  onChange: (name: string) => void;
}) {
  const { name, width } = parseMedia(value);
  const [recording, setRecording] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [focused, setFocused] = useState(false);
  const [url, setUrl] = useState('');
  const [natural, setNatural] = useState(0);
  const [zoom, setZoom] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const opened = useRef(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const mimePrefix = kind === 'image' ? 'image/' : 'audio/';

  // Resolve the asset URL for the current file.
  useEffect(() => {
    let live = true;
    if (name) mediaUrl(name).then((u) => live && setUrl(u));
    else setUrl('');
    setNatural(0);
    return () => {
      live = false;
    };
  }, [name]);

  // WKWebView drops this <img>'s asset when the lightbox tears down a second
  // <img> for the same URL; re-fetch after the overlay closes so it never blanks.
  // Re-resolve from the `url` state (not the live DOM src, which may already be
  // gone — reading it back would then bail and leave the image blank).
  useEffect(() => {
    if (zoom !== null) {
      opened.current = true;
      return;
    }
    if (!opened.current || !imgRef.current || !url) return;
    imgRef.current.removeAttribute('src');
    imgRef.current.src = url;
  }, [zoom, url]);

  async function storeFile(file: File) {
    if (!file.type.startsWith(mimePrefix)) return;
    const fromName = file.name.includes('.') ? file.name.split('.').pop()! : '';
    const ext = (fromName || file.type.split('/')[1] || (kind === 'image' ? 'png' : 'm4a')).replace('jpeg', 'jpg');
    onChange(buildMedia(await saveBlob(file, ext))); // fresh file: no width yet
  }

  // While this field has focus, capture ⌘V paste at the document level — the
  // most reliable way to receive clipboard images inside a WKWebView.
  useEffect(() => {
    if (!focused) return;
    const handler = async (e: ClipboardEvent) => {
      const item = Array.from(e.clipboardData?.items ?? []).find((i) => i.type.startsWith(mimePrefix));
      if (!item) return;
      e.preventDefault();
      const blob = item.getAsFile();
      if (blob) await storeFile(blob);
    };
    document.addEventListener('paste', handler);
    return () => document.removeEventListener('paste', handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focused, mimePrefix]);

  async function pick() {
    const filters =
      kind === 'image'
        ? [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic'] }]
        : [{ name: 'Audio', extensions: ['m4a', 'mp3', 'wav', 'aac', 'webm', 'ogg'] }];
    const picked = await openDialog({ multiple: false, filters });
    if (typeof picked !== 'string') return;
    onChange(buildMedia(await api.saveMediaFromPath(picked)));
  }

  async function onDrop(e: React.DragEvent) {
    const file = Array.from(e.dataTransfer?.files ?? []).find((f) => f.type.startsWith(mimePrefix));
    if (!file) return;
    e.preventDefault();
    setDragOver(false);
    await storeFile(file);
  }

  async function toggleRecord() {
    if (recording) {
      recorderRef.current?.stop();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : 'audio/webm';
      const rec = new MediaRecorder(stream, { mimeType: mime });
      chunksRef.current = [];
      rec.ondataavailable = (e) => e.data.size > 0 && chunksRef.current.push(e.data);
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        setRecording(false);
        const blob = new Blob(chunksRef.current, { type: mime });
        if (blob.size === 0) return;
        onChange(buildMedia(await saveBlob(blob, mime === 'audio/mp4' ? 'm4a' : 'webm')));
      };
      recorderRef.current = rec;
      rec.start();
      setRecording(true);
    } catch (err) {
      alert(`Microphone unavailable: ${err}`);
    }
  }

  const percent = width && natural ? Math.round((width / natural) * 100) : 100;
  function setPercent(p: number) {
    if (!natural || !name || !Number.isFinite(p) || p <= 0) return;
    onChange(buildMedia(name, Math.max(1, Math.round((natural * p) / 100))));
  }

  return (
    <div
      ref={boxRef}
      className={`media-picker${dragOver ? ' drag-over' : ''}${focused ? ' focused' : ''}`}
      tabIndex={0}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onMouseDown={() => boxRef.current?.focus()}
      onDrop={onDrop}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
    >
      {name ? (
        <div className="media-preview">
          {kind === 'image' ? (
            url && (
              <img
                ref={imgRef}
                className="media-full"
                src={url}
                alt=""
                title="Click to view full size"
                style={width ? { width: `${width}px`, maxWidth: '100%' } : { maxWidth: '100%' }}
                onClick={() => setZoom(url)}
                onLoad={(e) => {
                  const nw = e.currentTarget.naturalWidth;
                  setNatural(nw);
                  // Make "original size" explicit so the card matches the note.
                  if (!width && nw > 0) onChange(buildMedia(name, nw));
                }}
              />
            )
          ) : (
            <AudioPlayer name={name} />
          )}
        </div>
      ) : (
        <div className="media-empty">
          {kind === 'image' ? '🖼 Drop or paste an image here' : '🔊 Drop or paste audio here'} — or click to focus, then ⌘V
        </div>
      )}

      <div className="media-actions">
        <button type="button" className="rte-btn" title={kind === 'image' ? 'Choose image' : 'Choose audio file'} onClick={pick}>
          📎 {kind === 'image' ? 'Choose file' : 'Choose file'}
        </button>
        {kind === 'audio' && (
          <button
            type="button"
            className={`rte-btn ${recording ? 'active' : ''}`}
            title={recording ? 'Stop recording' : 'Record from microphone'}
            onClick={toggleRecord}
          >
            {recording ? '⏹ Stop' : '🎙 Record'}
          </button>
        )}
        {name && kind === 'image' && (
          <span className="media-size">
            <label>Size</label>
            <select value={SIZE_PRESETS.includes(percent) ? percent : 'custom'} onChange={(e) => setPercent(Number(e.target.value))} disabled={!natural}>
              {SIZE_PRESETS.map((p) => (
                <option key={p} value={p}>{p}%</option>
              ))}
              {!SIZE_PRESETS.includes(percent) && <option value="custom">{percent}%</option>}
            </select>
            <input
              type="number"
              className="media-size-input"
              min={1}
              value={percent}
              disabled={!natural}
              onChange={(e) => setPercent(Number(e.target.value))}
              title="Custom size (% of original)"
            />
            <span className="muted">%</span>
          </span>
        )}
        {name && (
          <button type="button" className="link-btn danger" onClick={() => onChange('')}>
            Remove
          </button>
        )}
      </div>
      <Lightbox src={zoom} onClose={() => setZoom(null)} />
    </div>
  );
}

/**
 * The editing widget for a single attribute value. `value` is always a string:
 * text/number/link raw; longtext = HTML; image/audio = media filename.
 */
export function AttributeInput({
  attr,
  value,
  onChange,
}: {
  attr: Attribute;
  value: string;
  onChange: (value: string) => void;
}) {
  switch (attr.atype) {
    case 'longtext':
      return (
        <RichTextEditor
          initialHtml={value}
          onChange={(html) => onChange(serializeHtml(html))}
          allowCloze
          clozeGroups
          placeholder={attr.name}
        />
      );
    case 'number':
      return (
        <input
          type="text"
          inputMode="decimal"
          className="field-input"
          value={value}
          // Numbers only: optional leading minus, digits, one decimal point.
          onChange={(e) => {
            const v = e.target.value;
            if (v === '' || /^-?\d*\.?\d*$/.test(v)) onChange(v);
          }}
          placeholder={attr.name}
          {...NO_AUTO}
        />
      );
    case 'link':
      return (
        <input
          type="url"
          className="field-input"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="https://…"
          {...NO_AUTO}
        />
      );
    case 'image':
    case 'audio':
      return <MediaPicker kind={attr.atype} value={value} onChange={onChange} />;
    default:
      return (
        <input
          type="text"
          className="field-input"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={attr.name}
          {...NO_AUTO}
        />
      );
  }
}
