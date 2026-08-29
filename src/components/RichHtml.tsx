import { useEffect, useMemo, useState } from 'react';
import { resolveMediaHtml } from '../media';
import Lightbox from './Lightbox';

/**
 * For a multi-cloze card targeting one group: demote every OTHER group's
 * spoiler to plain text (drop the cloze class + data-c), keep the target.
 * Pure string→string — newly materialized cards arrive pre-isolated from
 * Rust, but older card content still carries all groups.
 */
export function isolateClozeGroup(html: string, group: number): string {
  const div = document.createElement('div');
  div.innerHTML = html;
  div.querySelectorAll<HTMLElement>('.cloze').forEach((el) => {
    const n = parseInt(el.getAttribute('data-c') ?? '', 10);
    if (n !== group) {
      el.classList.remove('cloze');
      el.removeAttribute('data-c');
      if (!el.className) el.removeAttribute('class');
    }
  });
  return div.innerHTML;
}

/**
 * Render stored card HTML: resolves data-media references to real asset URLs
 * and controls cloze spoilers (`covered` hides them, `revealed` shows them).
 */
export default function RichHtml({
  html,
  spoilers = 'revealed',
  className = '',
  clozeGroup = null,
}: {
  html: string;
  spoilers?: 'covered' | 'revealed';
  className?: string;
  /**
   * For multi-cloze cards: only the spoiler(s) with this `data-c` group act as
   * the blank (hidden while covered). Spans of other groups render as normal
   * text. `null` (default) = single-group behaviour: every `.cloze` toggles.
   */
  clozeGroup?: number | null;
}) {
  const [zoom, setZoom] = useState<string | null>(null);

  // Derive the displayed HTML purely. Mutating the live DOM instead is a trap:
  // consecutive cards from one note share an identical html string, so React
  // skips resetting innerHTML and the previous card's mutations leak through.
  const shown = useMemo(
    () => (clozeGroup == null ? html : isolateClozeGroup(html, clozeGroup)),
    [html, clozeGroup]
  );

  // Media URLs are baked into the rendered string (never set on the live DOM):
  // React re-commits dangerouslySetInnerHTML on unrelated re-renders and wipes
  // imperative attributes — a hydrated src silently vanished on the very next
  // render (blank card images). `resolved.src` guards against showing a stale
  // resolution while a new card's html is still resolving.
  const [resolved, setResolved] = useState<{ src: string; out: string } | null>(null);
  useEffect(() => {
    let alive = true;
    resolveMediaHtml(shown).then((out) => {
      if (alive) setResolved({ src: shown, out });
    });
    return () => {
      alive = false;
    };
  }, [shown]);
  // While media is still resolving, paint nothing rather than the raw HTML:
  // its <img> tags have no src yet, so the "fallback" would be a broken/blank
  // image (and, on a flip card, lets the text side win the race visibly).
  const display = resolved && resolved.src === shown ? resolved.out : shown.includes('data-media') ? '' : shown;

  // Close the zoom overlay on Escape.
  useEffect(() => {
    if (!zoom) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setZoom(null);
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [zoom]);

  // Click any image to open it full-size.
  function onClick(e: React.MouseEvent) {
    const t = e.target as HTMLElement;
    if (t instanceof HTMLImageElement) setZoom(t.currentSrc || t.src);
  }

  return (
    <>
      <div
        className={`rich-html spoilers-${spoilers} ${className}`}
        onClick={onClick}
        dangerouslySetInnerHTML={{ __html: display }}
      />
      <Lightbox src={zoom} onClose={() => setZoom(null)} />
    </>
  );
}
