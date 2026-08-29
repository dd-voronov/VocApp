import { useEffect, useRef, useState } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import * as api from '../api';

export default function Settings() {
  const [settings, setSettings] = useState<Record<string, string>>({});
  const [autostart, setAutostartState] = useState(false);
  const [accessibility, setAccessibility] = useState<boolean | null>(null);
  const [dataLoc, setDataLoc] = useState<api.DataLocation | null>(null);
  const [relocating, setRelocating] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const savedTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    api.getSettings().then(setSettings);
    api.getAutostart().then(setAutostartState);
    api.checkAccessibility().then(setAccessibility);
    api.getDataLocation().then(setDataLoc);
  }, []);

  async function changeDataLocation() {
    const picked = await openDialog({ directory: true, multiple: false });
    if (typeof picked !== 'string') return;
    if (dataLoc && picked === dataLoc.path) return;
    const ok = window.confirm(
      `Move VocApp's data to:\n\n${picked}\n\n` +
        `Your database, media, and deck CSVs are copied there. The old ` +
        `location is left untouched as a backup. VocApp then restarts to use ` +
        `the new location. Continue?`
    );
    if (!ok) return;
    setRelocating(true);
    try {
      await api.setDataLocation(picked);
      window.alert('Data copied. VocApp will now restart.');
      await api.relaunchApp();
    } catch (err) {
      setRelocating(false);
      window.alert(`Could not move data:\n${String(err)}`);
    }
  }

  function flash(msg: string) {
    setSaved(msg);
    window.clearTimeout(savedTimer.current);
    savedTimer.current = window.setTimeout(() => setSaved(null), 2000);
  }

  async function put(key: string, value: string) {
    setSettings((s) => ({ ...s, [key]: value }));
    await api.setSetting(key, value);
    flash('Saved');
  }

  const hotkeyToggle = settings['hotkey_toggle'] ?? 'ctrl+super+t';
  const hotkeySave = settings['hotkey_save'] ?? 'ctrl+super+s';
  const hotkeySwap = settings['hotkey_swap'] ?? 'ctrl+super+x';

  async function applyHotkeys(toggle: string, save: string, swap: string) {
    try {
      await api.updateHotkeys(toggle, save, swap);
      setSettings((s) => ({ ...s, hotkey_toggle: toggle, hotkey_save: save, hotkey_swap: swap }));
      flash('Hotkeys updated');
    } catch (e) {
      alert(String(e));
      api.getSettings().then(setSettings); // revert to stored values
    }
  }

  return (
    <div className="page">
      <div className="page-header"><h2>Settings</h2>{saved && <span className="lookup-saved">{saved} ✓</span>}</div>

      <section className="settings-section">
        <h4>Hotkeys</h4>
        <HotkeyField
          label="Open / close translate popup"
          value={hotkeyToggle}
          onChange={(v) => applyHotkeys(v, hotkeySave, hotkeySwap)}
        />
        <HotkeyField
          label="Save selected entries"
          value={hotkeySave}
          onChange={(v) => applyHotkeys(hotkeyToggle, v, hotkeySwap)}
        />
        <HotkeyField
          label="Swap language pair"
          value={hotkeySwap}
          onChange={(v) => applyHotkeys(hotkeyToggle, hotkeySave, v)}
        />
        <p className="settings-hint">Click a field, then press the key combination you want.</p>
      </section>

      <section className="settings-section">
        <h4>Lookup</h4>
        <label className="field row checkbox">
          <input
            type="checkbox"
            checked={settings['show_definitions'] !== 'false'}
            onChange={(e) => put('show_definitions', String(e.target.checked))}
          />
          <span>Definitions & Explain mode</span>
        </label>
        <p className="settings-hint">
          Off: the popup stays compact and saves translations only — no definition card for English
          words and no Translate/Explain switcher.
        </p>
      </section>

      <section className="settings-section">
        <h4>Study</h4>
        <label className="field row">
          <span>Cards per session</span>
          <input
            type="number"
            min={5}
            max={100}
            value={settings['session_cap'] ?? '20'}
            onChange={(e) => put('session_cap', e.target.value)}
          />
        </label>
      </section>

      <section className="settings-section">
        <h4>Pronunciation</h4>
        <label className="field row">
          <span>Speaking rate: {settings['tts_rate'] ?? '145'} wpm</span>
          <input
            type="range"
            min={100}
            max={220}
            step={5}
            value={settings['tts_rate'] ?? '145'}
            onChange={(e) => put('tts_rate', e.target.value)}
          />
        </label>
        <p className="settings-hint">macOS default is ~175; 145 is ≈20% slower — clearer for learning.</p>
      </section>

      <section className="settings-section">
        <h4>Daily reminder</h4>
        <label className="field row">
          <span>Remind me at</span>
          <input
            type="time"
            value={settings['reminder_time'] ?? '19:00'}
            onChange={(e) => put('reminder_time', e.target.value)}
          />
        </label>
        <p className="settings-hint">One notification per day when cards are due. The menu-bar counter stays on all day.</p>
      </section>

      <section className="settings-section">
        <h4>System</h4>
        <label className="field row checkbox">
          <input
            type="checkbox"
            checked={autostart}
            onChange={async (e) => {
              const on = e.target.checked;
              setAutostartState(on);
              try {
                await api.setAutostart(on);
                flash(on ? 'Will start at login' : 'Autostart off');
              } catch (err) {
                setAutostartState(!on);
                alert(String(err));
              }
            }}
          />
          <span>Start VocApp at login</span>
        </label>

        <div className="field row">
          <span>Accessibility permission</span>
          {accessibility === null ? (
            <span>checking…</span>
          ) : accessibility ? (
            <span className="perm-ok">✓ granted — selection capture works</span>
          ) : (
            <span className="perm-row">
              <span className="perm-missing">not granted — the popup can't read selections</span>
              <button
                onClick={async () => {
                  await api.requestAccessibility();
                  // Re-check after the user visits System Settings.
                  setTimeout(() => api.checkAccessibility().then(setAccessibility), 3000);
                }}
              >
                Grant…
              </button>
            </span>
          )}
        </div>

        <div className="field row">
          <span>Data location</span>
          <span className="perm-row">
            <button onClick={() => api.revealDataLocation()} disabled={relocating}>
              Reveal
            </button>
            <button onClick={changeDataLocation} disabled={relocating}>
              {relocating ? 'Moving…' : 'Change…'}
            </button>
          </span>
        </div>
        <p className="settings-hint">
          <code>{dataLoc ? dataLoc.path : '…'}</code>
          {dataLoc?.is_default ? ' (default)' : ''}
          <br />
          Holds your database, media, and the deck CSV mirror. Change it to keep
          your data in a synced folder — VocApp copies everything and restarts.
          Decks are mirrored as CSV under <code>Glossaries/</code> (
          <a
            href="#"
            onClick={(e) => {
              e.preventDefault();
              api.openMirrorFolder();
            }}
          >
            open
          </a>
          ); edits to those files are not read back.
        </p>
        <label className="field row">
          <span>New cards per day</span>
          <input
            type="number"
            min={1}
            max={500}
            value={settings['import_new_per_day'] ?? '10'}
            onChange={(e) => put('import_new_per_day', e.target.value)}
          />
        </label>
        <p className="settings-hint">
          New cards are drip-fed: this many become due each day instead of the whole batch at once.
          Applies to Anki imports, decks made from collections, and resetting a deck.
        </p>
      </section>
    </div>
  );
}

function HotkeyField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const [recording, setRecording] = useState(false);

  function prettify(v: string): string {
    return v
      .split('+')
      .map((p) => ({ ctrl: '⌃', super: '⌘', alt: '⌥', shift: '⇧' }[p] ?? p.toUpperCase()))
      .join('');
  }

  return (
    <label className="field row">
      <span>{label}</span>
      <input
        readOnly
        className={`hotkey-input ${recording ? 'recording' : ''}`}
        value={recording ? 'Press keys…' : prettify(value)}
        onFocus={() => setRecording(true)}
        onBlur={() => setRecording(false)}
        onKeyDown={(e) => {
          e.preventDefault();
          if (['Control', 'Meta', 'Alt', 'Shift', 'Escape'].includes(e.key)) return;
          const parts: string[] = [];
          if (e.ctrlKey) parts.push('ctrl');
          if (e.metaKey) parts.push('super');
          if (e.altKey) parts.push('alt');
          if (e.shiftKey) parts.push('shift');
          if (parts.length === 0) return; // require at least one modifier
          parts.push(e.key.toLowerCase());
          onChange(parts.join('+'));
          setRecording(false);
          (e.target as HTMLInputElement).blur();
        }}
      />
    </label>
  );
}
