import { useEffect, useState } from 'react';
import Glossaries from './Glossaries';
import Study from './Study';
import Stats from './Stats';
import Settings from './Settings';
import Collections from './Collections';
import LookupPanel from '../components/LookupPanel';
import * as api from '../api';

type Tab = 'study' | 'translate' | 'glossaries' | 'collections' | 'stats' | 'settings';

const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: 'study', label: 'Study', icon: '🧠' },
  { id: 'translate', label: 'Translate', icon: '🔤' },
  { id: 'glossaries', label: 'Decks', icon: '📚' },
  { id: 'collections', label: 'Collections', icon: '🗂️' },
  { id: 'stats', label: 'Stats', icon: '📈' },
  { id: 'settings', label: 'Settings', icon: '⚙️' },
];

export default function MainApp() {
  const [tab, setTab] = useState<Tab>('glossaries');
  const [readAloud, setReadAloud] = useState(true);
  const [autoAdvance, setAutoAdvance] = useState(false);
  // A term (e.g. a synonym clicked in Study) to look up on the Translate tab.
  const [translateSeed, setTranslateSeed] = useState<string | null>(null);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    import('@tauri-apps/api/event').then(({ listen }) => {
      listen<string>('navigate', (e) => {
        const t = e.payload as Tab;
        if (TABS.some((x) => x.id === t)) setTab(t);
      }).then((u) => (unlisten = u));
    });
    api.getSettings().then((s) => {
      setReadAloud(s['study_autoplay'] !== 'false');
      setAutoAdvance(s['study_autoadvance'] === 'true');
    }).catch(() => {});
    return () => unlisten?.();
  }, []);

  // App-wide study toggles: R = read aloud, A = auto-advance. Ignored while
  // typing in a field or while a modal is open, so they never eat real input.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
      if (document.querySelector('.modal-backdrop')) return;
      if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        setReadAloud((v) => {
          const next = !v;
          api.setSetting('study_autoplay', String(next)).catch(() => {});
          return next;
        });
      } else if (e.key === 'a' || e.key === 'A') {
        e.preventDefault();
        setAutoAdvance((v) => {
          const next = !v;
          api.setSetting('study_autoadvance', String(next)).catch(() => {});
          return next;
        });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="main-shell">
      <nav className="sidebar">
        <div className="app-name">VocApp</div>
        {TABS.map((t) => (
          <button
            key={t.id}
            className={`nav-item ${tab === t.id ? 'active' : ''}`}
            onClick={() => setTab(t.id)}
          >
            <span className="nav-icon">{t.icon}</span> {t.label}
          </button>
        ))}
        <span className="sidebar-spacer" />
        <label className="sidebar-foot" title="Read cards aloud during study sessions">
          <input
            type="checkbox"
            checked={readAloud}
            onChange={(e) => {
              setReadAloud(e.target.checked);
              api.setSetting('study_autoplay', String(e.target.checked)).catch(() => {});
            }}
          />
          <span>🔊 Read aloud <span className="kbd-hint">R</span></span>
        </label>
        <label className="sidebar-foot" title="After a correct answer, jump to the next card automatically instead of waiting for you">
          <input
            type="checkbox"
            checked={autoAdvance}
            onChange={(e) => {
              setAutoAdvance(e.target.checked);
              api.setSetting('study_autoadvance', String(e.target.checked)).catch(() => {});
            }}
          />
          <span>⏭️ Auto-advance <span className="kbd-hint">A</span></span>
        </label>
      </nav>
      <main className="content">
        {/* Study stays mounted so an in-progress session survives tab switches;
            it only ends via its own "✕ End session" button. */}
        <div style={{ display: tab === 'study' ? 'contents' : 'none' }}>
          <Study
            active={tab === 'study'}
            autoplay={readAloud}
            autoAdvance={autoAdvance}
            onLookupTerm={(term) => {
              setTranslateSeed(term);
              setTab('translate');
            }}
          />
        </div>
        {tab === 'translate' && (
          <div className="translate-tab">
            <LookupPanel variant="embedded" seedTerm={translateSeed} />
          </div>
        )}
        {tab === 'glossaries' && <Glossaries />}
        {tab === 'collections' && <Collections />}
        {tab === 'stats' && <Stats />}
        {tab === 'settings' && <Settings />}
      </main>
    </div>
  );
}
