import { createPortal } from 'react-dom';

/**
 * Full-screen image overlay. Rendered into <body> so it covers the whole app.
 * Click anywhere (or press Esc via the parent) to close.
 */
export default function Lightbox({ src, onClose }: { src: string | null; onClose: () => void }) {
  if (!src) return null;
  return createPortal(
    <div className="lightbox" onClick={onClose} role="dialog" aria-modal>
      <img className="lightbox-img" src={src} alt="" />
      <div className="lightbox-hint">Click anywhere to close</div>
    </div>,
    document.body,
  );
}
