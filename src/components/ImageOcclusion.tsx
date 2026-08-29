import { useCallback, useEffect, useRef, useState } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import * as api from '../api';
import { mediaUrl, saveBlob } from '../media';
import type { ImageContent, Sticker } from '../types';

const MIN_SIZE = 0.02; // stickers smaller than 2% of the image are discarded

/** Study-time renderer: covers stickers, reveals the target(s) on flip. */
export function OcclusionView({
  content,
  revealed,
}: {
  content: ImageContent;
  revealed: boolean;
}) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    mediaUrl(content.image).then(setUrl);
  }, [content.image]);

  if (!url) return null;
  const targets = new Set(content.target);
  return (
    <div className="occlusion-frame">
      <img src={url} draggable={false} />
      {content.stickers.map((s, i) => {
        const isTarget = targets.has(i);
        // hide-one: only the target is covered; hide-all: everything covered.
        const covered = content.mode === 'hide-all' ? (isTarget ? !revealed : true) : isTarget && !revealed;
        if (!covered) return null;
        return (
          <span
            key={i}
            className={`sticker cover ${isTarget ? 'target' : ''}`}
            style={{ left: pc(s.x), top: pc(s.y), width: pc(s.w), height: pc(s.h) }}
          />
        );
      })}
    </div>
  );
}

const pc = (v: number) => `${v * 100}%`;

interface EditorProps {
  value: ImageContent | null;
  onChange: (v: ImageContent | null) => void;
}

/**
 * Editor: pick/paste an image, then drag on it to draw spoiler stickers.
 * Stickers can be moved, resized (corner handle) and deleted.
 */
export default function ImageOcclusionEditor({ value, onChange }: EditorProps) {
  const [url, setUrl] = useState<string | null>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<
    | { kind: 'draw'; startX: number; startY: number }
    | { kind: 'move'; idx: number; dx: number; dy: number }
    | { kind: 'resize'; idx: number }
    | null
  >(null);
  const [draft, setDraft] = useState<Sticker | null>(null);

  useEffect(() => {
    if (value?.image) mediaUrl(value.image).then(setUrl);
    else setUrl(null);
  }, [value?.image]);

  async function pickImage() {
    const picked = await openDialog({
      multiple: false,
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic'] }],
    });
    if (typeof picked !== 'string') return;
    const name = await api.saveMediaFromPath(picked);
    onChange({ image: name, stickers: [], mode: value?.mode ?? 'hide-one', target: [] });
  }

  async function onPaste(e: React.ClipboardEvent) {
    const item = Array.from(e.clipboardData?.items ?? []).find((i) => i.type.startsWith('image/'));
    if (!item) return;
    e.preventDefault();
    const blob = item.getAsFile();
    if (!blob) return;
    const ext = (item.type.split('/')[1] ?? 'png').replace('jpeg', 'jpg');
    const name = await saveBlob(blob, ext);
    onChange({ image: name, stickers: [], mode: value?.mode ?? 'hide-one', target: [] });
  }

  const norm = useCallback((e: { clientX: number; clientY: number }) => {
    const rect = frameRef.current!.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    };
  }, []);

  function onMouseDown(e: React.MouseEvent) {
    if (!value || !frameRef.current) return;
    if ((e.target as HTMLElement).closest('.sticker')) return; // handled below
    const p = norm(e);
    dragRef.current = { kind: 'draw', startX: p.x, startY: p.y };
    setDraft({ x: p.x, y: p.y, w: 0, h: 0 });
  }

  function stickerMouseDown(e: React.MouseEvent, idx: number) {
    if (!value) return;
    e.stopPropagation();
    const p = norm(e);
    const s = value.stickers[idx];
    if ((e.target as HTMLElement).classList.contains('resize-handle')) {
      dragRef.current = { kind: 'resize', idx };
    } else {
      dragRef.current = { kind: 'move', idx, dx: p.x - s.x, dy: p.y - s.y };
    }
  }

  function onMouseMove(e: React.MouseEvent) {
    const drag = dragRef.current;
    if (!drag || !value) return;
    const p = norm(e);
    if (drag.kind === 'draw') {
      setDraft({
        x: Math.min(drag.startX, p.x),
        y: Math.min(drag.startY, p.y),
        w: Math.abs(p.x - drag.startX),
        h: Math.abs(p.y - drag.startY),
      });
    } else if (drag.kind === 'move') {
      const s = value.stickers[drag.idx];
      const nx = Math.min(1 - s.w, Math.max(0, p.x - drag.dx));
      const ny = Math.min(1 - s.h, Math.max(0, p.y - drag.dy));
      updateSticker(drag.idx, { ...s, x: nx, y: ny });
    } else {
      const s = value.stickers[drag.idx];
      updateSticker(drag.idx, {
        ...s,
        w: Math.max(MIN_SIZE, p.x - s.x),
        h: Math.max(MIN_SIZE, p.y - s.y),
      });
    }
  }

  function onMouseUp() {
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag?.kind === 'draw' && draft && value) {
      if (draft.w >= MIN_SIZE && draft.h >= MIN_SIZE) {
        onChange({ ...value, stickers: [...value.stickers, draft] });
      }
      setDraft(null);
    }
  }

  function updateSticker(idx: number, s: Sticker) {
    if (!value) return;
    const stickers = value.stickers.map((old, i) => (i === idx ? s : old));
    onChange({ ...value, stickers });
  }

  function removeSticker(idx: number) {
    if (!value) return;
    onChange({ ...value, stickers: value.stickers.filter((_, i) => i !== idx) });
  }

  if (!value?.image) {
    return (
      <div className="occlusion-empty" tabIndex={0} onPaste={onPaste}>
        <button type="button" onClick={pickImage}>Choose image…</button>
        <span className="settings-hint">or click here and paste an image (⌘V)</span>
      </div>
    );
  }

  return (
    <div className="occlusion-editor" onPaste={onPaste}>
      <div className="field row">
        <span>Question mode</span>
        <select
          value={value.mode}
          onChange={(e) => onChange({ ...value, mode: e.target.value as ImageContent['mode'] })}
        >
          <option value="hide-one">Hide One, Guess One — only the asked area is covered</option>
          <option value="hide-all">Hide All, Guess One — everything covered, flip reveals one</option>
        </select>
      </div>
      <div
        ref={frameRef}
        className="occlusion-frame editing"
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onMouseUp={onMouseUp}
        onMouseLeave={onMouseUp}
      >
        {url && <img src={url} draggable={false} />}
        {value.stickers.map((s, i) => (
          <span
            key={i}
            className="sticker editable"
            style={{ left: pc(s.x), top: pc(s.y), width: pc(s.w), height: pc(s.h) }}
            onMouseDown={(e) => stickerMouseDown(e, i)}
          >
            <span className="sticker-num">{i + 1}</span>
            <button type="button" className="sticker-del" onMouseDown={(e) => e.stopPropagation()}
              onClick={() => removeSticker(i)}>✕</button>
            <span className="resize-handle" />
          </span>
        ))}
        {draft && (
          <span className="sticker draft"
            style={{ left: pc(draft.x), top: pc(draft.y), width: pc(draft.w), height: pc(draft.h) }} />
        )}
      </div>
      <p className="settings-hint">
        Drag on the image to add a spoiler sticker. Each sticker becomes one card
        ({value.stickers.length || 'no'} sticker{value.stickers.length === 1 ? '' : 's'} → {value.stickers.length || 'no'} card{value.stickers.length === 1 ? '' : 's'}).
        <button type="button" className="link-btn" onClick={pickImage}>Replace image…</button>
      </p>
    </div>
  );
}
