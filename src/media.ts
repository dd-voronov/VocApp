import { convertFileSrc } from '@tauri-apps/api/core';
import * as api from './api';

let mediaDirPromise: Promise<string> | null = null;
export function mediaDir(): Promise<string> {
  return (mediaDirPromise ??= api.getMediaDir());
}

export async function mediaUrl(name: string): Promise<string> {
  const dir = await mediaDir();
  return convertFileSrc(`${dir}/${name}`);
}

/** Persist a Blob into the media store; returns the stored file name. */
export async function saveBlob(blob: Blob, ext: string): Promise<string> {
  const b64 = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
  return api.saveMedia(b64, ext);
}

/**
 * Resolve `data-media` references inside a live DOM subtree: set the real
 * asset-protocol src on <img>/<audio> and make audio playable.
 */
export async function hydrateMedia(root: HTMLElement): Promise<void> {
  const nodes = Array.from(root.querySelectorAll<HTMLElement>('[data-media]'));
  await Promise.all(
    nodes.map(async (el) => {
      const name = el.getAttribute('data-media');
      if (!name) return;
      const url = await mediaUrl(name);
      if (el instanceof HTMLImageElement) {
        el.src = url;
      } else if (el instanceof HTMLAudioElement) {
        el.src = url;
        el.controls = true;
        el.preload = 'metadata';
      }
    })
  );
}

/**
 * Resolve `data-media` references by baking real asset URLs into the HTML
 * *string* (src/controls/preload as attributes). For content rendered via
 * dangerouslySetInnerHTML this is the only safe strategy: React re-commits
 * that innerHTML on unrelated re-renders, silently wiping any src set on the
 * live DOM afterwards (hydrateMedia-style) — the image goes blank and, with
 * the html string unchanged, nothing ever re-hydrates. hydrateMedia stays
 * for DOM React doesn't manage (the contentEditable editor).
 */
export async function resolveMediaHtml(html: string): Promise<string> {
  if (!html.includes('data-media')) return html;
  const div = document.createElement('div');
  div.innerHTML = html;
  await Promise.all(
    Array.from(div.querySelectorAll<HTMLElement>('[data-media]')).map(async (el) => {
      const name = el.getAttribute('data-media');
      if (!name) return;
      const url = await mediaUrl(name);
      el.setAttribute('src', url);
      if (el instanceof HTMLAudioElement) {
        el.setAttribute('controls', '');
        el.setAttribute('preload', 'metadata');
      }
    })
  );
  return div.innerHTML;
}

/**
 * Warm the media referenced by a card's HTML before the card is shown:
 * resolve its data-media references and kick off the image fetch/decode so
 * the card paints complete (no flag-pops-in-late frame) when it arrives.
 */
export async function preloadMediaHtml(html: string): Promise<void> {
  if (!html.includes('data-media')) return;
  const out = await resolveMediaHtml(html);
  const div = document.createElement('div');
  div.innerHTML = out;
  div.querySelectorAll<HTMLImageElement>('img[src]').forEach((img) => {
    new Image().src = img.src;
  });
}

/** Strip volatile attributes (resolved src) before persisting editor HTML. */
export function serializeHtml(html: string): string {
  const div = document.createElement('div');
  div.innerHTML = html;
  div.querySelectorAll('[data-media]').forEach((el) => {
    el.removeAttribute('src');
    el.removeAttribute('controls');
    el.removeAttribute('preload');
  });
  return div.innerHTML;
}

export function stripHtml(html: string): string {
  const div = document.createElement('div');
  div.innerHTML = html;
  return (div.textContent ?? '').replace(/\s+/g, ' ').trim();
}
