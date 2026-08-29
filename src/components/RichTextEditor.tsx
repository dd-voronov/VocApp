import { useEffect, useRef, useState } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import * as api from '../api';
import { hydrateMedia, mediaUrl, saveBlob } from '../media';

const TEXT_COLORS = ['#1d2530', '#e0413f', '#e8890c', '#1baf7a', '#2a78d6', '#8e44ad'];
const HILITE_COLORS = ['#fff3a3', '#ffd6d6', '#d3f2e0', '#d6e6ff', '#f0d9ff', 'transparent'];

interface Props {
  initialHtml: string;
  onChange: (html: string) => void;
  allowCloze?: boolean;
  /**
   * When set, each spoiler is tagged with an independent cloze group number
   * (`data-c`), so one text yields several cloze cards (Anki-style c1/c2/…).
   * Off (default) = a single ungrouped spoiler group that reveals together.
   */
  clozeGroups?: boolean;
  placeholder?: string;
}

/**
 * contentEditable rich text editor: B/I/U, super/subscript, clear formatting,
 * text & highlight colors, cloze spoilers, image attach (Finder or paste),
 * microphone recording.
 */
export default function RichTextEditor({ initialHtml, onChange, allowCloze, clozeGroups, placeholder }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [colorOpen, setColorOpen] = useState<'fore' | 'hilite' | null>(null);
  const [recording, setRecording] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  // Popover for an existing spoiler: renumber its group (c1, c2, …) or remove it.
  const [clozeMenu, setClozeMenu] = useState<{ span: HTMLElement; top: number; left: number } | null>(null);
  const clozeMenuRef = useRef<HTMLDivElement>(null);

  // Dismiss the spoiler popover on outside click or Escape.
  useEffect(() => {
    if (!clozeMenu) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (clozeMenuRef.current?.contains(t) || clozeMenu.span.contains(t)) return;
      setClozeMenu(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setClozeMenu(null);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [clozeMenu]);

  // Set initial content once; afterwards the DOM is the source of truth.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.innerHTML = initialHtml;
    hydrateMedia(el);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const emit = () => {
    if (ref.current) onChange(ref.current.innerHTML);
  };

  function exec(cmd: string, value?: string) {
    ref.current?.focus();
    document.execCommand(cmd, false, value);
    emit();
  }

  function insertHtmlAtCaret(html: string) {
    ref.current?.focus();
    document.execCommand('insertHTML', false, html);
    emit();
  }

  /** Next unused cloze group number in the current editor content. */
  function nextClozeGroup(): number {
    const el = ref.current;
    if (!el) return 1;
    let max = 0;
    el.querySelectorAll<HTMLElement>('.cloze[data-c]').forEach((s) => {
      const n = parseInt(s.getAttribute('data-c') ?? '', 10);
      if (!Number.isNaN(n) && n > max) max = n;
    });
    return max + 1;
  }

  /** Every group number currently used, ascending. */
  function usedClozeGroups(): number[] {
    const el = ref.current;
    if (!el) return [];
    const seen = new Set<number>();
    el.querySelectorAll<HTMLElement>('.cloze[data-c]').forEach((s) => {
      const n = parseInt(s.getAttribute('data-c') ?? '', 10);
      if (!Number.isNaN(n)) seen.add(n);
    });
    return [...seen].sort((a, b) => a - b);
  }

  /** Open the renumber/remove popover for a clicked spoiler span. */
  function onAreaClick(e: React.MouseEvent) {
    if (!allowCloze) return;
    const span = (e.target as HTMLElement).closest?.('.cloze') as HTMLElement | null;
    if (!span || !ref.current?.contains(span)) {
      setClozeMenu(null);
      return;
    }
    const rootRect = rootRef.current!.getBoundingClientRect();
    const rect = span.getBoundingClientRect();
    setClozeMenu({ span, top: rect.bottom - rootRect.top + 4, left: Math.max(6, rect.left - rootRect.left) });
  }

  function setSpanGroup(span: HTMLElement, n: number) {
    span.setAttribute('data-c', String(n));
    emit();
    setClozeMenu(null);
  }

  function removeSpoiler(span: HTMLElement) {
    span.replaceWith(...Array.from(span.childNodes));
    ref.current?.normalize();
    emit();
    setClozeMenu(null);
  }

  function makeCloze() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !ref.current) return;
    if (!ref.current.contains(sel.anchorNode)) return;
    const range = sel.getRangeAt(0);
    const frag = range.cloneContents();
    const div = document.createElement('div');
    div.appendChild(frag);
    // Unwrap any cloze spans caught inside the selection so we never nest one
    // spoiler in another (nesting would emit extra/duplicate data-c groups →
    // spurious cloze cards). Keep the inner text, drop the wrapper.
    div.querySelectorAll('.cloze').forEach((el) => el.replaceWith(...Array.from(el.childNodes)));
    const attr = clozeGroups ? ` data-c="${nextClozeGroup()}"` : '';
    insertHtmlAtCaret(`<span class="cloze"${attr}>${div.innerHTML}</span>&nbsp;`);
  }

  async function attachImage() {
    const picked = await openDialog({
      multiple: false,
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic'] }],
    });
    if (typeof picked !== 'string') return;
    const name = await api.saveMediaFromPath(picked);
    const url = await mediaUrl(name);
    insertHtmlAtCaret(`<img data-media="${name}" src="${url}">`);
  }

  async function onPaste(e: React.ClipboardEvent) {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageItem = items.find((i) => i.type.startsWith('image/'));
    if (!imageItem) return; // let text paste through normally
    e.preventDefault();
    const blob = imageItem.getAsFile();
    if (!blob) return;
    const ext = (imageItem.type.split('/')[1] ?? 'png').replace('jpeg', 'jpg');
    const name = await saveBlob(blob, ext);
    const url = await mediaUrl(name);
    insertHtmlAtCaret(`<img data-media="${name}" src="${url}">`);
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
        const ext = mime === 'audio/mp4' ? 'm4a' : 'webm';
        const name = await saveBlob(blob, ext);
        const url = await mediaUrl(name);
        insertHtmlAtCaret(`<audio data-media="${name}" src="${url}" controls preload="metadata"></audio>`);
      };
      recorderRef.current = rec;
      rec.start();
      setRecording(true);
    } catch (err) {
      alert(`Microphone unavailable: ${err}`);
    }
  }

  const Btn = ({ label, title, onClick, active }: { label: React.ReactNode; title: string; onClick: () => void; active?: boolean }) => (
    <button
      type="button"
      className={`rte-btn ${active ? 'active' : ''}`}
      title={title}
      onMouseDown={(e) => e.preventDefault()} // keep the editor selection
      onClick={onClick}
    >
      {label}
    </button>
  );

  return (
    <div className="rte" ref={rootRef}>
      <div className="rte-toolbar">
        <Btn label={<b>B</b>} title="Bold" onClick={() => exec('bold')} />
        <Btn label={<i>I</i>} title="Italic" onClick={() => exec('italic')} />
        <Btn label={<u>U</u>} title="Underline" onClick={() => exec('underline')} />
        <Btn label={<span>S<sup>2</sup></span>} title="Superscript" onClick={() => exec('superscript')} />
        <Btn label={<span>S<sub>2</sub></span>} title="Subscript" onClick={() => exec('subscript')} />
        <Btn label={<span>F<sub>x</sub></span>} title="Clear formatting" onClick={() => exec('removeFormat')} />
        <span className="rte-sep" />
        <span className="rte-color-wrap">
          <Btn label={<span className="rte-swatch" style={{ background: '#2a78d6' }} />} title="Text color"
            onClick={() => setColorOpen(colorOpen === 'fore' ? null : 'fore')} active={colorOpen === 'fore'} />
          {colorOpen === 'fore' && (
            <span className="rte-palette">
              {TEXT_COLORS.map((c) => (
                <button key={c} type="button" className="rte-swatch big" style={{ background: c }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => { exec('foreColor', c); setColorOpen(null); }} />
              ))}
            </span>
          )}
        </span>
        <span className="rte-color-wrap">
          <Btn label={<span className="rte-swatch rainbow" />} title="Highlight color"
            onClick={() => setColorOpen(colorOpen === 'hilite' ? null : 'hilite')} active={colorOpen === 'hilite'} />
          {colorOpen === 'hilite' && (
            <span className="rte-palette">
              {HILITE_COLORS.map((c) => (
                <button key={c} type="button" className={`rte-swatch big ${c === 'transparent' ? 'none' : ''}`}
                  style={{ background: c }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => { exec('hiliteColor', c); setColorOpen(null); }} />
              ))}
            </span>
          )}
        </span>
        {allowCloze && (
          <>
            <span className="rte-sep" />
            <Btn
              label="[…]"
              title={
                clozeGroups
                  ? 'Hide selection as a cloze blank. Each blank gets its own number (c1, c2, …) and becomes a separate card.'
                  : 'Hide selection as a cloze blank'
              }
              onClick={makeCloze}
            />
          </>
        )}
        <span className="rte-sep" />
        <Btn label="📎" title="Attach image (or paste from clipboard)" onClick={attachImage} />
        <Btn label={recording ? '⏹' : '🎙'} title={recording ? 'Stop recording' : 'Record audio from microphone'}
          onClick={toggleRecord} active={recording} />
      </div>
      <div
        ref={ref}
        className="rte-area"
        contentEditable
        suppressContentEditableWarning
        data-placeholder={placeholder ?? ''}
        onInput={emit}
        onBlur={emit}
        onPaste={onPaste}
        onClick={onAreaClick}
        spellCheck={false}
      />
      {clozeMenu && (
        <div className="cloze-menu" ref={clozeMenuRef} style={{ top: clozeMenu.top, left: clozeMenu.left }}>
          {clozeGroups &&
            (() => {
              const used = usedClozeGroups();
              const next = (used[used.length - 1] ?? 0) + 1;
              const current = parseInt(clozeMenu.span.getAttribute('data-c') ?? '', 10);
              return [...used, next].map((n) => (
                <button
                  key={n}
                  type="button"
                  className={`chip-num ${n === current ? 'active' : ''}`}
                  title={n === next ? `New group — its own card (c${n})` : `Move this blank to card c${n}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setSpanGroup(clozeMenu.span, n)}
                >
                  {n === next ? `+c${n}` : `c${n}`}
                </button>
              ));
            })()}
          <button
            type="button"
            className="chip-remove"
            title="Remove the spoiler, keep the text"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => removeSpoiler(clozeMenu.span)}
          >
            ✕ Remove
          </button>
        </div>
      )}
    </div>
  );
}
