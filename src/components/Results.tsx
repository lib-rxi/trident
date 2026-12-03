import { useContext, useMemo, useState } from 'react';
import { SessionsCtx } from '../ctx';
import { jsonPath, mergeCookies, setCookiesToHeader } from '../sessions';
import { Icon } from './Icon';
import type { FuzzResult } from '../types';
import { CodeEditor } from './CodeEditor';

export interface RunState {
  runId: string;
  total: number;
  startedAt: number;
  finishedAt: number | null;
  cancelled: boolean;
  error: string | null;
}

type SortKey = 'index' | 'status' | 'length' | 'words' | 'timeMs';

export const statusClass = (s: number | null) =>
  s == null ? 's-err' : s < 300 ? 's-2xx' : s < 400 ? 's-3xx' : s < 500 ? 's-4xx' : 's-5xx';

function pct(sorted: number[], p: number) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

export function Results({ run, results, onStop }: { run: RunState | null; results: FuzzResult[]; onStop: () => void }) {
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const [lenFilter, setLenFilter] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [sort, setSort] = useState<{ k: SortKey; desc: boolean }>({ k: 'index', desc: false });
  const [selected, setSelected] = useState<number | null>(null);
  const { sessions } = useContext(SessionsCtx);

  const stats = useMemo(() => {
    const byStatus = new Map<string, number>();
    const byLen = new Map<number, number>();
    const times: number[] = [];
    const bySession = new Map<string, Record<string, number>>();
    let errors = 0;
    for (const r of results) {
      if (r.session) {
        const cls = statusClass(r.status);
        const row = bySession.get(r.session) ?? {};
        row[cls] = (row[cls] ?? 0) + 1;
        bySession.set(r.session, row);
      }
      const k = r.status == null ? 'ERR' : String(r.status);
      byStatus.set(k, (byStatus.get(k) ?? 0) + 1);
      if (r.status == null) errors++;
      else {
        byLen.set(r.length, (byLen.get(r.length) ?? 0) + 1);
        times.push(r.timeMs);
      }
    }
    times.sort((a, b) => a - b);
    const lens = [...byLen.entries()].sort((a, b) => b[1] - a[1]);
    // The most common length is usually the "nothing interesting" baseline.
    const baseline = lens[0]?.[0];
    const anomalies = results.filter((r) => r.status != null && byLen.get(r.length) === 1 && lens.length > 1).length;
    return {
      byStatus: [...byStatus.entries()].sort((a, b) => a[0].localeCompare(b[0])),
      lens,
      baseline,
      anomalies,
      byLen,
      bySession: [...bySession.entries()],
      errors,
      min: times[0] ?? 0,
      max: times[times.length - 1] ?? 0,
      avg: times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : 0,
      p95: pct(times, 95),
    };
  }, [results]);

  const rows = useMemo(() => {
    const t = text.toLowerCase();
    const out = results.filter(
      (r) =>
        (statusFilter == null || (r.status == null ? 'ERR' : String(r.status)) === statusFilter) &&
        (lenFilter == null || r.length === lenFilter) &&
        (!t || Object.values(r.payloads).some((v) => v.toLowerCase().includes(t)) || r.body.toLowerCase().includes(t)),
    );
    out.sort((a, b) => {
      const d = ((a[sort.k] ?? -1) as number) - ((b[sort.k] ?? -1) as number);
      return sort.desc ? -d : d;
    });
    return out;
  }, [results, statusFilter, lenFilter, text, sort]);

  if (!run) {
    return (
      <div className="empty-hint">
        <div className="big">⟿</div>
        <p>Mark a variable, add values in the <strong>Fuzz</strong> tab, then press <kbd>Fuzz</kbd>. A summary of every response shows up here.</p>
      </div>
    );
  }

  const done = results.length;
  const running = run.finishedAt == null;
  const elapsed = ((run.finishedAt ?? Date.now()) - run.startedAt) / 1000;
  const rps = elapsed > 0 ? (done / elapsed).toFixed(1) : '0';
  const markerNames = Object.keys(results[0]?.payloads ?? {});
  const showSession = stats.bySession.length > 1;
  const sessionColor = (name: string | null) => (name ? sessions.find((s) => s.name === name)?.color : undefined) ?? '#71717a';
  const sel = results.find((r) => r.index === selected) ?? null;
  const header = (k: SortKey, label: string) => (
    <th onClick={() => setSort({ k, desc: sort.k === k ? !sort.desc : k !== 'index' })} className={sort.k === k ? 'sorted' : ''}>
      {label}
      {sort.k === k ? (sort.desc ? ' ↓' : ' ↑') : ''}
    </th>
  );

  return (
    <div className="results">
      <div className="progress">
        <div className="bar">
          <div style={{ width: `${run.total ? (100 * done) / run.total : 0}%` }} className={running ? 'live' : ''} />
        </div>
        <span className="small">
          {done.toLocaleString()} / {run.total.toLocaleString()} · {rps} req/s · {elapsed.toFixed(1)} s
          {run.cancelled && ' · stopped'}
          {!running && !run.cancelled && ' · done'}
        </span>
        {running && <button className="small danger" onClick={onStop}>Stop</button>}
      </div>
      {run.error && <div className="error-box">{run.error}</div>}

      <div className="cards">
        <div className="card">
          <label>Status codes</label>
          <div className="chips">
            {stats.byStatus.map(([s, n]) => (
              <button
                key={s}
                className={`chip ${statusClass(s === 'ERR' ? null : +s)} ${statusFilter === s ? 'on' : ''}`}
                onClick={() => setStatusFilter(statusFilter === s ? null : s)}
              >
                {s} <b>{n}</b>
              </button>
            ))}
          </div>
          <div className="stack">
            {stats.byStatus.map(([s, n]) => (
              <div key={s} className={statusClass(s === 'ERR' ? null : +s)} style={{ flex: n }} title={`${s}: ${n}`} />
            ))}
          </div>
        </div>
        <div className="card">
          <label>Response length</label>
          <div className="chips">
            {stats.lens.slice(0, 6).map(([l, n]) => (
              <button key={l} className={`chip ${lenFilter === l ? 'on' : ''} ${n === 1 && stats.lens.length > 1 ? 'odd' : ''}`} onClick={() => setLenFilter(lenFilter === l ? null : l)}>
                {l.toLocaleString()} B <b>{n}</b>
              </button>
            ))}
            {stats.lens.length > 6 && <span className="muted small">+{stats.lens.length - 6} more</span>}
          </div>
          <div className="muted small">
            {stats.lens.length} distinct · <span className="odd-text">{stats.anomalies} unique-length (worth a look)</span>
          </div>
        </div>
        <div className="card">
          <label>Timing (ms)</label>
          <div className="timing">
            <div><span>min</span>{stats.min}</div>
            <div><span>avg</span>{stats.avg}</div>
            <div><span>p95</span>{stats.p95}</div>
            <div><span>max</span>{stats.max}</div>
          </div>
          <div className="muted small">{stats.errors} network error{stats.errors === 1 ? '' : 's'}</div>
        </div>
      </div>

      {showSession && (
        <div className="card matrix-card">
          <label>Status by session — same payload, different identity</label>
          <table className="matrix">
            <thead>
              <tr>
                <th>session</th>
                <th className="s-2xx">2xx</th>
                <th className="s-3xx">3xx</th>
                <th className="s-4xx">4xx</th>
                <th className="s-5xx">5xx</th>
                <th className="s-err">err</th>
              </tr>
            </thead>
            <tbody>
              {stats.bySession.map(([name, row]) => (
                <tr key={name}>
                  <td>
                    <span className="sdot" style={{ background: sessionColor(name) }} /> {name}
                  </td>
                  {['s-2xx', 's-3xx', 's-4xx', 's-5xx', 's-err'].map((c) => (
                    <td key={c} className={row[c] ? c : 'zero'}>
                      {row[c] ?? 0}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="row gap filters">
        <input className="grow" placeholder="Filter by payload or response body…" value={text} onChange={(e) => setText(e.target.value)} />
        {(statusFilter || lenFilter != null || text) && (
          <button className="small ghost" onClick={() => (setStatusFilter(null), setLenFilter(null), setText(''))}>
            Clear filters
          </button>
        )}
        <span className="muted small">{rows.length.toLocaleString()} shown</span>
        <button className="small" onClick={() => navigator.clipboard.writeText(toCsv(rows, markerNames))}>Copy CSV</button>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {header('index', '#')}
              {showSession && <th>Session</th>}
              {markerNames.map((m) => (
                <th key={m}>§{m}§</th>
              ))}
              {header('status', 'Status')}
              {header('length', 'Length')}
              {header('words', 'Words')}
              {header('timeMs', 'Time')}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 5000).map((r) => (
              <tr
                key={r.index}
                onClick={() => setSelected(r.index)}
                className={`${selected === r.index ? 'sel' : ''} ${stats.byLen.get(r.length) === 1 && stats.lens.length > 1 && r.status != null ? 'odd' : ''}`}
              >
                <td className="muted">{r.index + 1}</td>
                {showSession && (
                  <td>
                    <span className="sdot" style={{ background: sessionColor(r.session) }} /> {r.session}
                  </td>
                )}
                {markerNames.map((m) => (
                  <td key={m} className="payload" title={r.payloads[m]}>
                    {r.payloads[m]}
                  </td>
                ))}
                <td>
                  <span className={`status ${statusClass(r.status)}`}>{r.status ?? 'ERR'}</span>
                  {r.retries > 0 && <span className="muted small"> ↻{r.retries}</span>}
                </td>
                <td>{r.status == null ? '—' : r.length.toLocaleString()}</td>
                <td>{r.status == null ? '—' : r.words.toLocaleString()}</td>
                <td>{r.timeMs}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length > 5000 && <div className="muted small pad">Showing the first 5,000 rows — filter to narrow down.</div>}
      </div>

      {sel && <ResponseDrawer r={sel} onClose={() => setSelected(null)} />}
    </div>
  );
}

function toCsv(rows: FuzzResult[], markers: string[]) {
  const esc = (s: string) => `"${s.replace(/"/g, '""')}"`;
  const head = ['index', 'session', ...markers, 'status', 'length', 'words', 'time_ms', 'error'];
  return [
    head.join(','),
    ...rows.map((r) =>
      [r.index + 1, esc(r.session ?? ''), ...markers.map((m) => esc(r.payloads[m] ?? '')), r.status ?? '', r.length, r.words, r.timeMs, esc(r.error ?? '')].join(','),
    ),
  ].join('\n');
}

export function prettyBody(r: FuzzResult): { text: string; lang: 'json' | 'text' } {
  if (r.contentType?.includes('json') || /^\s*[[{]/.test(r.body)) {
    try {
      return { text: JSON.stringify(JSON.parse(r.body), null, 2), lang: 'json' };
    } catch {
      /* not JSON after all */
    }
  }
  return { text: r.body, lang: 'text' };
}

export function ResponseView({ r }: { r: FuzzResult }) {
  const [tab, setTab] = useState<'body' | 'headers' | 'request'>('body');
  const body = useMemo(() => prettyBody(r), [r]);
  return (
    <div className="response">
      <div className="resp-meta">
        <span className={`status big ${statusClass(r.status)}`}>{r.status ?? 'ERROR'}</span>
        <span>{r.timeMs} ms</span>
        <span>{r.length.toLocaleString()} B</span>
        {r.contentType && <span className="muted">{r.contentType}</span>}
        {r.session && <span className="muted">as {r.session}</span>}
        <span className="grow" />
        <ExtractButton r={r} />
        <div className="seg small">
          {(['body', 'headers', 'request'] as const).map((t) => (
            <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
              {t === 'headers' ? `headers (${r.headers.length})` : t}
            </button>
          ))}
        </div>
      </div>
      {r.error && <div className="error-box">{r.error}</div>}
      {tab === 'body' && (
        <div className="editor-box grow">
          <CodeEditor value={body.text} lang={body.lang} readOnly height="100%" />
          {r.truncated && <div className="muted small pad">Body truncated (raise “Body kept per response” in Settings).</div>}
        </div>
      )}
      {tab === 'headers' && <HeaderList rows={r.headers} />}
      {tab === 'request' && (
        <div className="editor-box grow">
          <CodeEditor
            readOnly
            height="100%"
            value={`${r.method} ${r.url}\n${r.requestHeaders.map(([k, v]) => `${k}: ${v}`).join('\n')}${r.requestBody != null ? `\n\n${r.requestBody}` : ''}`}
          />
        </div>
      )}
    </div>
  );
}

function HeaderList({ rows }: { rows: [string, string][] }) {
  return (
    <div className="header-list">
      {rows.map(([k, v], i) => (
        <div key={i}>
          <span>{k}</span>
          <code>{v}</code>
        </div>
      ))}
    </div>
  );
}

function ResponseDrawer({ r, onClose }: { r: FuzzResult; onClose: () => void }) {
  return (
    <div className="resp-drawer">
      <div className="drawer-head2">
        <strong>#{r.index + 1}</strong>
        {Object.entries(r.payloads).map(([k, v]) => (
          <span key={k} className="marker-chip small">
            {k} = {v}
          </span>
        ))}
        <span className="grow" />
        <button className="icon ghost" onClick={onClose}>×</button>
      </div>
      <ResponseView r={r} />
    </div>
  );
}

/** Pulls a token/cookie/value out of a response into a session (e.g. after a login call). */
function ExtractButton({ r }: { r: FuzzResult }) {
  const { sessions, update } = useContext(SessionsCtx);
  const [open, setOpen] = useState(false);
  const [sid, setSid] = useState('');
  const [source, setSource] = useState<'json' | 'header' | 'setcookie'>('json');
  const [path, setPath] = useState('token');
  const [target, setTarget] = useState('token');
  const [msg, setMsg] = useState<string | null>(null);
  const hasSetCookie = r.headers.some(([k]) => k.toLowerCase() === 'set-cookie');
  if (!sessions.length) return null;
  const sess = sessions.find((s) => s.id === sid) ?? sessions[0];

  const run = () => {
    let value: string | null = null;
    if (source === 'json') value = jsonPath(r.body, path);
    else if (source === 'header') value = r.headers.find(([k]) => k.toLowerCase() === path.toLowerCase())?.[1] ?? null;
    else value = setCookiesToHeader(r.headers.filter(([k]) => k.toLowerCase() === 'set-cookie').map(([, v]) => v).join('\n')) || null;
    if (!value) return setMsg('Not found in this response.');
    if (source === 'setcookie') update({ ...sess, kind: sess.kind === 'custom' ? 'cookie' : sess.kind, cookies: mergeCookies(sess.cookies, value) });
    else if (target === 'token') update({ ...sess, token: value });
    else {
      const name = target.replace(/^var:/, '');
      const vars = sess.vars.some((v) => v.key === name)
        ? sess.vars.map((v) => (v.key === name ? { ...v, value } : v))
        : [...sess.vars, { id: Math.random().toString(36).slice(2), key: name, value, enabled: true }];
      update({ ...sess, vars });
    }
    setMsg(`Saved to ${sess.name}.`);
    setTimeout(() => setOpen(false), 900);
  };

  return (
    <div className="pop-wrap">
      <button className="small ghost" onClick={() => (setOpen(!open), setMsg(null))} title="Copy a token or cookie from this response into a session">
        <Icon name="key" size={13} /> To session
      </button>
      {open && (
        <div className="pop">
          <label>
            Session
            <select value={sess.id} onChange={(e) => setSid(e.target.value)}>
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
          </label>
          <label>
            From
            <select value={source} onChange={(e) => setSource(e.target.value as typeof source)}>
              <option value="json">JSON body path</option>
              <option value="header">Response header</option>
              {hasSetCookie && <option value="setcookie">Set-Cookie (merge cookies)</option>}
            </select>
          </label>
          {source !== 'setcookie' && (
            <>
              <label>
                {source === 'json' ? 'Path' : 'Header'}
                <input value={path} onChange={(e) => setPath(e.target.value)} placeholder={source === 'json' ? 'data.login.accessToken' : 'x-auth-token'} />
              </label>
              <label>
                Into
                <input value={target} onChange={(e) => setTarget(e.target.value)} placeholder="token  or  var:userId" />
              </label>
            </>
          )}
          <div className="row gap">
            <button className="small primary" onClick={run}>Save</button>
            {msg && <span className="hint">{msg}</span>}
          </div>
        </div>
      )}
    </div>
  );
}
