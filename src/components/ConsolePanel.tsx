import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getEntry, toCurl, type ConsoleEntry, type ConsoleStats } from '../console';
import { CodeEditor } from './CodeEditor';
import { Icon } from './Icon';
import { prettyBody, statusClass } from './Results';

type Src = ConsoleEntry['source']['kind'];
const SRC_LABEL: Record<Src, string> = { request: 'REST', schema: 'GQL', fuzz: 'FUZZ', flow: 'FLOW', collection: 'COLL' };
const SRC_CHIPS: { id: Src; label: string }[] = [
  { id: 'request', label: 'Requests' },
  { id: 'flow', label: 'Flows' },
  { id: 'collection', label: 'Collections' },
  { id: 'fuzz', label: 'Fuzz' },
];
const OPEN_IN: Record<Src, string> = {
  request: 'the request editor',
  schema: 'the request editor',
  fuzz: 'fuzz results',
  flow: 'the flow canvas',
  collection: 'the collection run',
};
type StatusF = '2xx' | '4xx' | '5xx' | 'err';

const badge = (e: ConsoleEntry) => {
  if (e.source.kind === 'request' && e.source.snapshot?.bodyKind === 'graphql') return 'GQL';
  return SRC_LABEL[e.source.kind];
};
const clock = (ts: number) => new Date(ts).toTimeString().slice(0, 8);
const hostPath = (u: string) => {
  try {
    const x = new URL(u);
    return { host: x.host, path: x.pathname + x.search };
  } catch {
    return { host: '', path: u };
  }
};
const statusMatch = (s: number | null, f: Set<StatusF>) =>
  !f.size || (s == null ? f.has('err') : s >= 500 ? f.has('5xx') : s >= 400 ? f.has('4xx') : f.has('2xx'));

function Spark({ data }: { data: number[] }) {
  const max = Math.max(1, ...data);
  const pts = data.map((v, i) => `${((i / (data.length - 1)) * 84).toFixed(1)},${(20 - (v / max) * 17).toFixed(1)}`);
  const d = `M${pts.join(' L')}`;
  return (
    <svg className="cn-spark" viewBox="0 0 84 22" preserveAspectRatio="none">
      <path d={`${d} L84,22 L0,22 Z`} className="fill" />
      <path d={d} className="line" />
    </svg>
  );
}

interface Props {
  entries: ConsoleEntry[];
  stats: ConsoleStats;
  height: number;
  onResize: (h: number) => void;
  onClose: () => void;
  onClear: () => void;
  onOpen: (e: ConsoleEntry) => void;
  onReplay: (e: ConsoleEntry) => void;
  toast: (m: string) => void;
}

export function ConsolePanel({ entries, stats, height, onResize, onClose, onClear, onOpen, onReplay, toast }: Props) {
  const [q, setQ] = useState('');
  const [srcF, setSrcF] = useState<Set<Src>>(new Set());
  const [statusF, setStatusF] = useState<Set<StatusF>>(new Set());
  const [selId, setSelId] = useState<string | null>(null);
  const [full, setFull] = useState<ConsoleEntry | null>(null);
  const [tab, setTab] = useState<'response' | 'request' | 'headers' | 'curl'>('response');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [paused, setPaused] = useState(false);
  const [frozen, setFrozen] = useState<ConsoleEntry[] | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const atBottom = useRef(true);
  const [unseen, setUnseen] = useState(0);
  const seenCount = useRef(0);

  const live = paused && frozen ? frozen : entries;
  const byId = useMemo(() => new Map(entries.map((e) => [e.id, e])), [entries]);
  const kids = useMemo(() => {
    const m = new Map<string, ConsoleEntry[]>();
    for (const e of live) if (e.parent) (m.get(e.parent) ?? m.set(e.parent, []).get(e.parent)!).push(e);
    return m;
  }, [live]);

  const matches = (e: ConsoleEntry): boolean => {
    if (srcF.size && !srcF.has(e.source.kind === 'schema' ? 'request' : e.source.kind)) return false;
    if (e.kind === 'group') {
      const ch = kids.get(e.id) ?? [];
      if (statusF.size && e.source.kind !== 'fuzz' && !ch.some((c) => c.kind === 'request' && statusMatch(c.result?.status ?? null, statusF))) return false;
      if (q) return e.label.toLowerCase().includes(q.toLowerCase()) || ch.some((c) => matches(c));
      return true;
    }
    if (e.kind === 'log') {
      if (statusF.size) return e.level === 'error' && statusF.has('err');
      return !q || (e.message ?? '').toLowerCase().includes(q.toLowerCase());
    }
    if (!statusMatch(e.result?.status ?? null, statusF)) return false;
    if (!q) return true;
    const s = q.toLowerCase();
    return e.label.toLowerCase().includes(s) || (e.result?.url ?? '').toLowerCase().includes(s) || String(e.result?.status ?? '').startsWith(s);
  };

  // Rows as rendered: top-level entries, with an open group's children under it.
  const rows = useMemo(() => {
    const top = live.filter((e) => !e.parent && matches(e)).slice(-800);
    const out: { e: ConsoleEntry; child: boolean }[] = [];
    for (const e of top) {
      out.push({ e, child: false });
      if (e.kind === 'group' && open.has(e.id)) for (const c of kids.get(e.id) ?? []) if (!q || matches(c) || e.label.toLowerCase().includes(q.toLowerCase())) out.push({ e: c, child: true });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, kids, open, q, srcF, statusF]);

  const maxMs = useMemo(() => Math.max(300, ...rows.map((r) => r.e.result?.timeMs ?? 0)), [rows]);
  const sel = selId ? byId.get(selId) ?? null : null;

  // Live tail: follow new rows when scrolled to the bottom, else count them.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const added = rows.length - seenCount.current;
    seenCount.current = rows.length;
    if (atBottom.current) el.scrollTop = el.scrollHeight;
    else if (added > 0) setUnseen((n) => n + added);
  }, [rows.length]);

  useEffect(() => {
    if (!sel) return setFull(null);
    if (!sel.light) return setFull(sel);
    let gone = false;
    getEntry(sel.id).then((f) => !gone && setFull(f ?? sel));
    return () => {
      gone = true;
    };
    // refetch when a running group updates, not on every list change
  }, [selId, sel?.group?.sent, sel?.group?.done]);

  const toggle = <T,>(set: Set<T>, v: T, put: (s: Set<T>) => void) => {
    const n = new Set(set);
    n.has(v) ? n.delete(v) : n.add(v);
    put(n);
  };
  const select = (e: ConsoleEntry) => {
    setSelId(e.id);
    if (e.kind === 'group') setOpen((o) => new Set(o).add(e.id));
  };

  const onKey = (ev: React.KeyboardEvent) => {
    if ((ev.target as HTMLElement).tagName === 'INPUT') {
      if (ev.key === 'Escape') (ev.target as HTMLElement).blur();
      return;
    }
    const i = rows.findIndex((r) => r.e.id === selId);
    if (ev.key === 'j' || ev.key === 'ArrowDown') {
      ev.preventDefault();
      const n = rows[Math.min(rows.length - 1, i + 1)];
      if (n) select(n.e);
    } else if (ev.key === 'k' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const n = rows[Math.max(0, i - 1)];
      if (n) select(n.e);
    } else if (ev.key === 'Enter' && sel && sel.kind !== 'log') {
      onOpen(sel);
    } else if (ev.key === '/') {
      ev.preventDefault();
      searchRef.current?.focus();
    } else if (ev.key === 'Escape') onClose();
  };
  useEffect(() => {
    document.querySelector<HTMLElement>(`.cn-row[data-id="${selId}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [selId]);

  const startDrag = (ev: React.MouseEvent) => {
    ev.preventDefault();
    const y0 = ev.clientY;
    const h0 = height;
    const move = (m: MouseEvent) => onResize(Math.max(200, Math.min(window.innerHeight - 120, h0 + (y0 - m.clientY))));
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  const d = stats.dist;
  const dTotal = d.ok + d.c4 + d.c5 + d.err;
  const rps = stats.rate.slice(-5).reduce((a, b) => a + b, 0) / 5;

  return (
    <div className="cn" style={{ height }} onKeyDown={onKey} tabIndex={-1}>
      <div className="cn-grip" onMouseDown={startDrag} />
      <div className="cn-head">
        <div className="cn-title">
          <span className={`cn-live ${paused ? 'paused' : ''}`} />
          Console
        </div>
        <div className="cn-stats">
          <div className="cn-stat">
            <small>req/s</small>
            <b>{rps.toFixed(rps < 10 ? 1 : 0)}</b>
            <Spark data={stats.rate} />
          </div>
          <div className="cn-stat">
            <small>p50</small>
            <b>
              {stats.p50}
              <i>ms</i>
            </b>
          </div>
          <div className="cn-stat">
            <small>p95</small>
            <b>
              {stats.p95}
              <i>ms</i>
            </b>
          </div>
          <div className="cn-stat">
            <small>err</small>
            <b className={stats.errRate > 0 ? 's-5xx' : ''}>{(stats.errRate * 100).toFixed(1)}%</b>
          </div>
          {dTotal > 0 && (
            <div className="cn-stat" title={`${d.ok} ok · ${d.c4} 4xx · ${d.c5} 5xx · ${d.err} failed`}>
              <div className="cn-dist">
                {d.ok > 0 && <i className="ok" style={{ flex: d.ok }} />}
                {d.c4 > 0 && <i className="c4" style={{ flex: d.c4 }} />}
                {d.c5 > 0 && <i className="c5" style={{ flex: d.c5 }} />}
                {d.err > 0 && <i className="err" style={{ flex: d.err }} />}
              </div>
            </div>
          )}
        </div>
        <span className="grow" />
        <span className="cn-keys">
          <kbd>J</kbd>
          <kbd>K</kbd> move · <kbd>↵</kbd> open · <kbd>/</kbd> filter
        </span>
        <button
          className="cn-ib"
          title={paused ? 'Resume live updates' : 'Pause live updates'}
          onClick={() => {
            setFrozen(paused ? null : entries);
            setPaused(!paused);
          }}
        >
          <Icon name={paused ? 'play' : 'stop'} size={12} />
        </button>
        <button className="cn-ib" title="Clear" onClick={() => (onClear(), setSelId(null))}>
          <Icon name="trash" size={14} />
        </button>
        <button className="cn-ib" title="Close (⌘J)" onClick={onClose}>
          <Icon name="close" size={14} />
        </button>
      </div>

      <div className="cn-filters">
        <label className="cn-search">
          <Icon name="search" size={14} />
          <input ref={searchRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by name, URL or status" spellCheck={false} />
        </label>
        <button className={`cn-chip ${!srcF.size ? 'on' : ''}`} onClick={() => setSrcF(new Set())}>
          All
        </button>
        {SRC_CHIPS.map((c) => (
          <button key={c.id} className={`cn-chip ${srcF.has(c.id) ? 'on' : ''}`} onClick={() => toggle(srcF, c.id, setSrcF)}>
            {c.label}
          </button>
        ))}
        <span className="cn-sep" />
        {(['2xx', '4xx', '5xx', 'err'] as StatusF[]).map((s) => (
          <button key={s} className={`cn-chip ${statusF.has(s) ? 'on' : ''}`} onClick={() => toggle(statusF, s, setStatusF)}>
            <i className={`dot d-${s}`} />
            {s === 'err' ? 'errors' : s}
          </button>
        ))}
      </div>

      <div className="cn-body">
        <div
          className="cn-list"
          ref={listRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            if (atBottom.current) setUnseen(0);
          }}
        >
          {rows.length === 0 && (
            <div className="cn-empty">
              <Icon name="send" size={20} />
              <p>{entries.length ? 'Nothing matches the filters.' : 'Requests you send, fuzz, chain or run show up here.'}</p>
            </div>
          )}
          {rows.map(({ e, child }) => (
            <Row key={e.id} e={e} child={child} sel={e.id === selId} open={open.has(e.id)} maxMs={maxMs} onClick={() => (e.kind === 'group' && e.id === selId ? toggle(open, e.id, setOpen) : select(e))} onOpen={() => onOpen(e)} />
          ))}
          {unseen > 0 && (
            <button
              className="cn-new"
              onClick={() => {
                const el = listRef.current;
                if (el) el.scrollTop = el.scrollHeight;
                setUnseen(0);
              }}
            >
              {unseen} new ↓
            </button>
          )}
        </div>
        <div className="cn-detail">
          {full ? (
            <Detail e={full} kids={kids.get(full.id) ?? []} tab={tab} setTab={setTab} onOpen={() => onOpen(full)} onReplay={() => onReplay(full)} onPick={select} toast={toast} />
          ) : (
            <div className="cn-empty">
              <p>Select an entry to see its summary.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Row({ e, child, sel, open, maxMs, onClick, onOpen }: { e: ConsoleEntry; child: boolean; sel: boolean; open: boolean; maxMs: number; onClick: () => void; onOpen: () => void }) {
  if (e.kind === 'log')
    return (
      <div className={`cn-row log ${e.level} ${child ? 'child' : ''} ${sel ? 'sel' : ''}`} data-id={e.id} onClick={onClick}>
        <span className="t">{clock(e.ts)}</span>
        <span className="msg">
          {e.level === 'error' ? '⚠' : 'ℹ'} {e.message}
        </span>
      </div>
    );
  if (e.kind === 'group') {
    const g = e.group!;
    const running = !g.done;
    const info =
      e.source.kind === 'fuzz'
        ? `${g.sent.toLocaleString()} / ${g.total.toLocaleString()}${g.serverErr + g.failed ? ` · ${g.serverErr + g.failed} errors` : ''}`
        : `${g.sent}/${g.total} steps${g.bad ? ' · failed' : g.done ? ' · ok' : ''}`;
    return (
      <div className={`cn-row group ${g.bad ? 'err' : ''} ${sel ? 'sel' : ''}`} data-id={e.id} onClick={onClick} onDoubleClick={onOpen}>
        <span className="t">{clock(e.ts)}</span>
        <span className={`cn-gstate ${running ? 'run' : g.bad ? 'bad' : g.cancelled ? 'idle' : 'ok'}`}>{running ? <i className="spinner" /> : g.bad ? '✕' : g.cancelled ? '■' : '✓'}</span>
        <span className="cn-url">
          <span className={`caret ${open ? 'open' : ''}`}>
            <Icon name="chevron" size={11} />
          </span>
          {e.label} <span className="dim">· {info}</span>
        </span>
        <span className="cn-badge">{badge(e)}</span>
        <span className="cn-bar">
          <i style={{ width: `${g.total ? Math.min(100, (g.sent / g.total) * 100) : 0}%` }} className={running ? 'live' : ''} />
        </span>
        <span className="dur">{running ? 'live' : `${g.timeMs.toLocaleString()}ms`}</span>
      </div>
    );
  }
  const r = e.result!;
  const { host, path } = hostPath(r.url);
  return (
    <div className={`cn-row ${child ? 'child' : ''} ${r.status == null || r.status >= 500 ? 'err' : ''} ${sel ? 'sel' : ''}`} data-id={e.id} onClick={onClick} onDoubleClick={onOpen}>
      <span className="t">{clock(e.ts)}</span>
      <span className={`cn-pill ${statusClass(r.status)}`}>{r.status ?? 'ERR'}</span>
      <span className="cn-url">
        <span className={`verb v-${r.method}`}>{r.method}</span>
        <span className="dim">{host}</span>
        {path}
        {child && <span className="dim"> · {e.label}</span>}
      </span>
      <span className="cn-badge">{badge(e)}</span>
      <span className="cn-bar">
        <i className={r.timeMs > 1000 ? 'slow' : ''} style={{ width: `${Math.max(2, Math.min(100, (r.timeMs / maxMs) * 100))}%` }} />
      </span>
      <span className="dur">{r.timeMs}ms</span>
    </div>
  );
}

function Detail({
  e,
  kids,
  tab,
  setTab,
  onOpen,
  onReplay,
  onPick,
  toast,
}: {
  e: ConsoleEntry;
  kids: ConsoleEntry[];
  tab: 'response' | 'request' | 'headers' | 'curl';
  setTab: (t: 'response' | 'request' | 'headers' | 'curl') => void;
  onOpen: () => void;
  onReplay: () => void;
  onPick: (e: ConsoleEntry) => void;
  toast: (m: string) => void;
}) {
  const r = e.result;
  const body = useMemo(() => (r ? prettyBody(r) : null), [r]);
  const openBtn = (
    <button className="cn-open" title={`Open in ${OPEN_IN[e.source.kind]}`} onClick={onOpen}>
      <Icon name="send" size={12} /> Open
    </button>
  );

  if (e.kind === 'log')
    return (
      <div className="cn-card">
        <div className="cn-ctop">
          <span className={`cn-level ${e.level}`}>{e.level}</span>
          <span className="grow">{e.label}</span>
          {openBtn}
        </div>
        <pre className="cn-logmsg">{e.message}</pre>
      </div>
    );

  if (e.kind === 'group') {
    const g = e.group!;
    return (
      <>
        <div className="cn-card">
          <div className="cn-ctop">
            <span className="cn-badge">{badge(e)}</span>
            <span className="cn-curl grow">{e.label}</span>
            {openBtn}
          </div>
          <div className="cn-sub">{g.done ? (g.cancelled ? 'Stopped' : g.bad ? 'Finished with failures' : 'Finished') : 'Running'} · opens in {OPEN_IN[e.source.kind]}</div>
          <div className="cn-meta">
            <div>
              <small>Sent</small>
              <b>
                {g.sent.toLocaleString()}/{g.total.toLocaleString()}
              </b>
            </div>
            <div>
              <small>2xx/3xx</small>
              <b className="s-2xx">{g.ok.toLocaleString()}</b>
            </div>
            <div>
              <small>4xx</small>
              <b className={g.clientErr ? 's-4xx' : ''}>{g.clientErr.toLocaleString()}</b>
            </div>
            <div>
              <small>5xx/failed</small>
              <b className={g.serverErr + g.failed ? 's-5xx' : ''}>{(g.serverErr + g.failed).toLocaleString()}</b>
            </div>
          </div>
          <div className="cn-wf">
            <div className="track">
              <i className="b" style={{ flex: g.sent }} />
              <i style={{ flex: Math.max(0, g.total - g.sent) }} />
            </div>
            <div className="lg">
              <span>{g.timeMs.toLocaleString()} ms elapsed</span>
              <span>{g.total ? Math.round((g.sent / g.total) * 100) : 0}%</span>
            </div>
          </div>
        </div>
        {kids.length > 0 ? (
          <div className="cn-steps">
            {kids.map((k) => (
              <button key={k.id} className={`cn-step ${k.kind}`} onClick={() => onPick(k)}>
                {k.kind === 'request' ? (
                  <>
                    <span className={`status ${statusClass(k.result?.status ?? null)}`}>{k.result?.status ?? 'ERR'}</span>
                    <span className="grow">{k.label}</span>
                    <span className="dim">{k.result?.timeMs}ms</span>
                  </>
                ) : (
                  <span className={`grow dim ${k.level}`}>{k.message}</span>
                )}
              </button>
            ))}
          </div>
        ) : (
          <div className="cn-empty small">
            <p>{e.source.kind === 'fuzz' ? 'Individual fuzz results live in the Fuzz results tab. Open to see them.' : 'No steps yet.'}</p>
          </div>
        )}
      </>
    );
  }

  if (!r) return null;
  const ttfb = r.ttfbMs ?? 0;
  const { path } = hostPath(r.url);
  return (
    <>
      <div className="cn-card">
        <div className="cn-ctop">
          <span className={`status big ${statusClass(r.status)}`}>{r.status ?? 'ERR'}</span>
          <span className={`verb v-${r.method}`}>{r.method}</span>
          <span className="cn-curl grow" title={r.url}>
            {path}
          </span>
          {openBtn}
        </div>
        <div className="cn-sub">
          {e.label} · opens in {OPEN_IN[e.source.kind]}
          {e.source.kind === 'request' || e.source.kind === 'schema' ? ' with this response' : ''}
        </div>
        <div className="cn-meta">
          <div>
            <small>Time</small>
            <b>{r.timeMs}ms</b>
          </div>
          <div>
            <small>Size</small>
            <b>{r.length >= 1024 ? `${(r.length / 1024).toFixed(1)} KB` : `${r.length} B`}</b>
          </div>
          <div>
            <small>Session</small>
            <b className="v">{r.session ?? '—'}</b>
          </div>
          <div>
            <small>Source</small>
            <b>
              <span className="cn-badge">{badge(e)}</span>
            </b>
          </div>
        </div>
        {r.status != null && (
          <div className="cn-wf">
            <div className="track">
              <i style={{ flex: ttfb }} />
              <i className="b" style={{ flex: Math.max(1, r.timeMs - ttfb) }} />
            </div>
            <div className="lg">
              <span>waiting (TTFB) {ttfb}ms</span>
              <span>download {Math.max(0, r.timeMs - ttfb)}ms</span>
            </div>
          </div>
        )}
        {r.error && <div className="error-box">{r.error}</div>}
      </div>
      <div className="seg small cn-tabs">
        {(['response', 'request', 'headers', 'curl'] as const).map((t) => (
          <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
            {t === 'curl' ? 'cURL' : t === 'headers' ? `Headers (${r.headers.length})` : t[0].toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>
      <div className="editor-box grow cn-code">
        {tab === 'response' && body && <CodeEditor value={body.text} lang={body.lang} readOnly height="100%" />}
        {tab === 'request' && (
          <CodeEditor readOnly height="100%" value={`${r.method} ${r.url}\n${r.requestHeaders.map(([k, v]) => `${k}: ${v}`).join('\n')}${r.requestBody ? `\n\n${r.requestBody}` : ''}`} />
        )}
        {tab === 'headers' && <CodeEditor readOnly height="100%" value={r.headers.map(([k, v]) => `${k}: ${v}`).join('\n')} />}
        {tab === 'curl' && <CodeEditor readOnly height="100%" value={toCurl(r)} />}
      </div>
      <div className="cn-acts">
        <button onClick={onReplay}>
          <Icon name="redo" size={13} /> Replay
        </button>
        <button
          onClick={() =>
            navigator.clipboard
              .writeText(toCurl(r))
              .then(() => toast('Copied as cURL'))
              .catch(() => toast('Could not copy'))
          }
        >
          <Icon name="copy" size={13} /> Copy cURL
        </button>
        <button
          onClick={() =>
            navigator.clipboard
              .writeText(r.body)
              .then(() => toast('Copied response body'))
              .catch(() => toast('Could not copy'))
          }
        >
          <Icon name="copy" size={13} /> Copy body
        </button>
      </div>
    </>
  );
}

