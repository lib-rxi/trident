import { useState } from 'react';
import { emptyMarker, parseValues, usedMarkers } from '../request';
import type { Encoding, MarkerCfg, Mode, ReqDoc } from '../types';
import { BUILTIN_LISTS, numberRange } from '../wordlists';
import { NO_SESSION, type Session } from '../sessions';

const MODES: { id: Mode; label: string; help: string }[] = [
  { id: 'sniper', label: 'Sniper', help: 'One variable at a time; the others keep their default. Requests = sum of list sizes.' },
  { id: 'batteringRam', label: 'Battering ram', help: 'The same value goes into every variable. Uses the first variable’s list.' },
  { id: 'pitchfork', label: 'Pitchfork', help: 'Lists are paired line by line (1st with 1st…). Stops at the shortest list.' },
  { id: 'clusterbomb', label: 'Cluster bomb', help: 'Every combination of every list. Requests = product of list sizes.' },
];

const ENCODINGS: { id: Encoding; label: string }[] = [
  { id: 'auto', label: 'Auto (by location)' },
  { id: 'none', label: 'Raw' },
  { id: 'url', label: 'URL-encode' },
  { id: 'json', label: 'JSON-string escape' },
  { id: 'base64', label: 'Base64' },
];

export function FuzzPanel({ doc, onChange, total, sessions }: { doc: ReqDoc; onChange: (d: ReqDoc) => void; total: number; sessions: Session[] }) {
  const names = usedMarkers(doc);
  const orphans = Object.keys(doc.markers).filter((n) => !names.includes(n));
  const setMarker = (name: string, patch: Partial<MarkerCfg>) =>
    onChange({ ...doc, markers: { ...doc.markers, [name]: { ...(doc.markers[name] ?? emptyMarker()), ...patch } } });

  return (
    <div className="fuzz">
      <div className="fuzz-modes">
        {MODES.map((m) => (
          <button key={m.id} className={`mode ${doc.mode === m.id ? 'on' : ''}`} onClick={() => onChange({ ...doc, mode: m.id })}>
            <strong>{m.label}</strong>
            <span>{m.help}</span>
          </button>
        ))}
      </div>

      <div className="card sessions-pick">
        <div className="card-title">Run as</div>
        <p className="hint">
          Pick several identities to send every payload once per session — then compare status codes per session in the results to spot broken
          access control. With none picked, the request’s own session is used.
        </p>
        <div className="chips">
          {[{ id: NO_SESSION, name: 'anonymous', color: '#71717a' }, ...sessions].map((s) => {
            const on = (doc.fuzzSessions ?? []).includes(s.id);
            return (
              <button
                key={s.id}
                className={`session-chip ${on ? 'on' : ''}`}
                style={{ ['--c' as string]: s.color }}
                onClick={() =>
                  onChange({ ...doc, fuzzSessions: on ? doc.fuzzSessions.filter((x) => x !== s.id) : [...(doc.fuzzSessions ?? []), s.id] })
                }
              >
                <i /> {s.name}
              </button>
            );
          })}
        </div>
      </div>

      {names.length === 0 ? (
        <div className="empty-hint">
          <div className="big">§</div>
          <p>
            No fuzz variables yet. Select text in the URL, a param, a header or the body and press <kbd>Mark §</kbd> (or{' '}
            <kbd>⌘/Ctrl ⇧ M</kbd>). You can also type <code>§name§</code> anywhere.
          </p>
        </div>
      ) : (
        <>
          <div className="muted small total-line">
            <strong>{total.toLocaleString()}</strong> request{total === 1 ? '' : 's'} will be sent with these lists.
          </div>
          {names.map((n) => (
            <MarkerCard key={n} name={n} cfg={doc.markers[n] ?? emptyMarker()} onChange={(p) => setMarker(n, p)} />
          ))}
        </>
      )}

      {orphans.length > 0 && (
        <div className="muted small">
          Unused saved lists: {orphans.join(', ')}{' '}
          <button
            className="link"
            onClick={() => onChange({ ...doc, markers: Object.fromEntries(Object.entries(doc.markers).filter(([k]) => names.includes(k))) })}
          >
            clear
          </button>
        </div>
      )}
    </div>
  );
}

function MarkerCard({ name, cfg, onChange }: { name: string; cfg: MarkerCfg; onChange: (p: Partial<MarkerCfg>) => void }) {
  const [gen, setGen] = useState(false);
  const [range, setRange] = useState({ from: 1, to: 100, step: 1, pad: 0 });
  const count = parseValues(cfg.values).length;
  const append = (vals: string[]) => onChange({ values: (cfg.values.trim() ? cfg.values.replace(/\n*$/, '\n') : '') + vals.join('\n') });

  const loadFile = (f: File | undefined) => {
    if (!f) return;
    f.text().then((t) => onChange({ values: t.replace(/\r\n/g, '\n') }));
  };

  return (
    <div className="marker-card">
      <div className="marker-head">
        <span className="marker-chip">§{name}§</span>
        <label className="small muted">
          default
          <input value={cfg.default} onChange={(e) => onChange({ default: e.target.value })} placeholder="(empty)" />
        </label>
        <label className="small muted">
          encoding
          <select value={cfg.encoding} onChange={(e) => onChange({ encoding: e.target.value as Encoding })}>
            {ENCODINGS.map((e) => (
              <option key={e.id} value={e.id}>
                {e.label}
              </option>
            ))}
          </select>
        </label>
        <span className="grow" />
        <span className="count">{count.toLocaleString()} values</span>
      </div>
      <textarea
        className="values"
        spellCheck={false}
        value={cfg.values}
        placeholder={'one payload per line\nadmin\n1\n../../etc/passwd'}
        onChange={(e) => onChange({ values: e.target.value })}
      />
      <div className="marker-actions">
        <label className="btn small">
          Load wordlist…
          <input type="file" accept=".txt,.lst,.list,.csv,text/plain" hidden onChange={(e) => loadFile(e.target.files?.[0])} />
        </label>
        <select
          className="small"
          value=""
          onChange={(e) => {
            if (e.target.value) append(BUILTIN_LISTS[e.target.value]);
          }}
        >
          <option value="">+ Built-in list…</option>
          {Object.keys(BUILTIN_LISTS).map((k) => (
            <option key={k} value={k}>
              {k} ({BUILTIN_LISTS[k].length})
            </option>
          ))}
        </select>
        <button className="small" onClick={() => setGen(!gen)}>
          + Number range
        </button>
        <button className="small" onClick={() => onChange({ values: [...new Set(parseValues(cfg.values))].join('\n') })}>
          Dedupe
        </button>
        <button className="small ghost" onClick={() => onChange({ values: '' })}>
          Clear
        </button>
      </div>
      {gen && (
        <div className="range-gen">
          {(['from', 'to', 'step', 'pad'] as const).map((k) => (
            <label key={k} className="small muted">
              {k}
              <input type="number" value={range[k]} onChange={(e) => setRange({ ...range, [k]: +e.target.value })} />
            </label>
          ))}
          <button
            className="small primary"
            onClick={() => {
              append(numberRange(range.from, range.to, range.step, range.pad));
              setGen(false);
            }}
          >
            Add {Math.max(0, Math.floor((range.to - range.from) / (range.step || 1)) + 1).toLocaleString()}
          </button>
        </div>
      )}
    </div>
  );
}
