import { invoke } from '@tauri-apps/api/core';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  CHECK_KINDS,
  evalResult,
  newItem,
  type Check,
  type CheckKind,
  type Collection,
  type CollectionItem,
  type CollectionRun,
  type FlowStepOutcome,
  type RunRow,
} from '../collections';
import { buildSteps, type Flow } from '../flows';
import { buildTemplate, emptyMarker, usedMarkers } from '../request';
import { NO_SESSION, anonymousVariant, toVariant, type Session, type Variant } from '../sessions';
import { uid, type FuzzResult, type ReqDoc, type Settings } from '../types';
import { Icon } from './Icon';
import { consoleLog } from '../console';
import { KVTable } from './KVTable';
import { ResponseView, statusClass } from './Results';

interface Props {
  collection: Collection;
  onChange: (c: Collection) => void;
  docs: ReqDoc[];
  flows: Flow[];
  sessions: Session[];
  settings: Settings;
  openDoc: (id: string) => void;
  openFlow: (id: string) => void;
  /** Set by the console's Open button: expand this item's row. */
  consoleFocus?: { itemId: string; runId: string; nonce: number };
  toast?: (m: string) => void;
  /** Bring a request/flow from elsewhere into this collection (copy a request, save or move a flow). Returns the id to reference. */
  bringIn: (kind: CollectionItem['kind'], refId: string) => string | null;
  /** Remove an item; deletes the request/flow it owns (asking first). Resolves false if cancelled. */
  removeItem: (it: CollectionItem) => Promise<boolean>;
}

/** Last run per collection, kept across navigation. */
const runCache = new Map<string, CollectionRun>();

const methodOf = (d?: ReqDoc) => (d ? (d.bodyKind === 'graphql' ? 'GQL' : d.method) : '—');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Who = { label: string; variant: Variant | null | 'own'; color: string };

export function CollectionView({ collection, onChange, docs, flows, sessions, settings, openDoc, openFlow, consoleFocus, toast, bringIn, removeItem }: Props) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [focus, setFocus] = useState<string | null>(null);
  const [run, setRun] = useState<CollectionRun | null>(runCache.get(collection.id) ?? null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const stopRef = useRef(false);
  const runningRef = useRef(false);

  useEffect(() => {
    if (run) runCache.set(collection.id, run);
  }, [run, collection.id]);
  useEffect(() => {
    setSelected(new Set());
    setFocus(null);
    setRun(runCache.get(collection.id) ?? null);
  }, [collection.id]);
  useEffect(() => {
    const focus = consoleFocus;
    if (!focus) return;
    const r = runCache.get(collection.id);
    if (!r) return toast?.('That run is no longer in memory.');
    if (r.id !== focus.runId) toast?.('Showing the latest run of this collection.');
    const row = r.rows.find((x) => x.itemId === focus.itemId);
    if (row) {
      setExpanded(row.key);
      setTimeout(() => document.querySelector(`[data-row="${row.key}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [consoleFocus?.nonce]);

  const set = (patch: Partial<Collection>) => onChange({ ...collection, ...patch });
  const setItem = (id: string, patch: Partial<CollectionItem>) => set({ items: collection.items.map((i) => (i.id === id ? { ...i, ...patch } : i)) });
  const docOf = (i: CollectionItem) => (i.kind === 'request' ? docs.find((d) => d.id === i.refId) : undefined);
  const flowOf = (i: CollectionItem) => (i.kind === 'flow' ? flows.find((f) => f.id === i.refId) : undefined);
  const nameOf = (i: CollectionItem) => (i.kind === 'request' ? docOf(i)?.name : flowOf(i)?.name) ?? 'Missing item';

  const addRef = (kind: CollectionItem['kind'], src: string, before?: string) => {
    const refId = bringIn(kind, src);
    setAdding(false);
    if (!refId) return;
    const it = newItem(kind, refId);
    const items = [...collection.items];
    const at = before ? items.findIndex((x) => x.id === before) : -1;
    if (at >= 0) items.splice(at, 0, it);
    else items.push(it);
    set({ items });
    setAdding(false);
  };

  const onDrop = (e: React.DragEvent, before?: string) => {
    setDragOver(null);
    const moving = e.dataTransfer.getData('application/trident-item');
    const doc = e.dataTransfer.getData('application/trident-doc');
    const flow = e.dataTransfer.getData('application/trident-flow');
    if (!moving && !doc && !flow) return;
    e.preventDefault();
    e.stopPropagation();
    if (moving) {
      if (moving === before) return;
      const items = collection.items.filter((x) => x.id !== moving);
      const it = collection.items.find((x) => x.id === moving)!;
      const at = before ? items.findIndex((x) => x.id === before) : -1;
      if (at >= 0) items.splice(at, 0, it);
      else items.push(it);
      set({ items });
    } else if (doc) addRef('request', doc, before);
    else addRef('flow', flow, before);
  };
  const acceptsDrag = (e: React.DragEvent) =>
    ['application/trident-item', 'application/trident-doc', 'application/trident-flow'].some((t) => e.dataTransfer.types.includes(t));

  // -------------------------------------------------------------- runner
  const identities = (): Who[] => {
    const picked = collection.sessionIds.filter((id) => id === NO_SESSION || sessions.some((s) => s.id === id));
    if (!picked.length) return [{ label: '', variant: 'own', color: '#6b6f76' }];
    return picked.map((id) => {
      if (id === NO_SESSION) return { label: 'anonymous', variant: anonymousVariant(), color: '#6b6f76' };
      const s = sessions.find((x) => x.id === id)!;
      return { label: s.name, variant: toVariant(s), color: s.color };
    });
  };
  const collVars = () => Object.fromEntries(collection.vars.filter((v) => v.enabled && v.key.trim()).map((v) => [v.key.trim(), v.value]));
  const withVars = (v: Variant | null): Variant => {
    const base = v ?? { label: '', headers: [], query: [], vars: {} };
    return { ...base, vars: { ...collVars(), ...base.vars } };
  };

  const patchRow = (key: string, patch: Partial<RunRow>) =>
    setRun((r) => (r ? { ...r, rows: r.rows.map((x) => (x.key === key ? { ...x, ...patch } : x)) } : r));

  const runItems = async (ids?: string[]) => {
    if (runningRef.current) return;
    const items = collection.items.filter((i) => (ids ? ids.includes(i.id) : i.enabled));
    if (!items.length) return;
    const who = identities();
    const rows: RunRow[] = items.flatMap((i) =>
      who.map((w) => ({
        key: `${i.id}:${w.label}`,
        itemId: i.id,
        kind: i.kind,
        name: nameOf(i),
        session: w.label,
        state: 'queued' as const,
        result: null,
        checks: [],
        reason: '',
        timeMs: 0,
      })),
    );
    const runId = uid();
    setRun({ id: runId, collectionId: collection.id, startedAt: Date.now(), finishedAt: null, cancelled: false, rows });
    setExpanded(null);
    stopRef.current = false;
    runningRef.current = true;
    let stopAll = false;

    for (let n = 0; n < rows.length; n++) {
      const row = rows[n];
      if (stopRef.current || stopAll) {
        patchRow(row.key, { state: 'skipped', reason: stopRef.current ? 'Stopped' : 'Skipped after a failure' });
        continue;
      }
      if (n > 0 && settings.delayMs > 0) await sleep(settings.delayMs);
      const item = items.find((i) => i.id === row.itemId)!;
      const w = who.find((x) => x.label === row.session)!;
      patchRow(row.key, { state: 'running' });
      const t0 = performance.now();
      try {
        if (item.kind === 'request') {
          const doc = docOf(item);
          if (!doc) throw new Error('This request was deleted');
          const own = sessions.find((s) => s.id === doc.sessionId);
          const variant = withVars(w.variant === 'own' ? (own ? toVariant(own) : null) : w.variant);
          const r = await invoke<FuzzResult>('send_once', {
            job: {
              runId,
              request: buildTemplate(doc),
              markers: usedMarkers(doc).map((m) => {
                const c = doc.markers[m] ?? emptyMarker();
                return { name: m, default: c.default, values: [], encoding: c.encoding };
              }),
              mode: 'sniper',
              settings,
              variants: [variant],
              console: { kind: 'collection', label: `${collection.name} · ${row.name}`, collectionId: collection.id, runId, itemId: item.id },
            },
          });
          const ev = evalResult(item.checks, r);
          if (!ev.ok) consoleLog({ kind: 'collection', label: `${collection.name} · ${row.name}`, collectionId: collection.id, runId, itemId: item.id }, 'error', `${row.name}: ${ev.reason || 'check failed'}`);
          patchRow(row.key, { state: ev.ok ? 'passed' : 'failed', result: r, checks: ev.results, reason: ev.reason, timeMs: r.timeMs });
          if (!ev.ok && collection.stopOnFail) stopAll = true;
        } else {
          const flow = flowOf(item);
          if (!flow) throw new Error('This flow was deleted');
          const steps = buildSteps(flow, docs, sessions).map((s) => ({ ...s, variant: withVars(w.variant === 'own' ? s.variant : w.variant) }));
          const events = await invoke<{ nodeId: string; state: string; result: FuzzResult | null; error: string | null }[]>('run_flow_collect', {
            job: {
              runId,
              steps,
              settings: { ...settings, bodyPreviewBytes: Math.max(settings.bodyPreviewBytes, 8 * 1024 * 1024) },
              only: null,
              seed: {},
              console: { kind: 'collection', label: `${collection.name} · ${row.name}`, collectionId: collection.id, runId, itemId: item.id, flowId: flow.id },
            },
          });
          const outcomes: FlowStepOutcome[] = events.map((e) => ({
            nodeId: e.nodeId,
            name: steps.find((s) => s.id === e.nodeId)?.name ?? 'step',
            state: e.state,
            result: e.result,
            error: e.error,
          }));
          const bad = outcomes.find((o) => o.state === 'failed');
          const last = [...outcomes].reverse().find((o) => o.result)?.result ?? null;
          const ok = !bad && outcomes.some((o) => o.state === 'done');
          patchRow(row.key, {
            state: ok ? 'passed' : 'failed',
            result: last,
            steps: outcomes,
            reason: bad ? `${bad.name}: ${bad.error ?? `HTTP ${bad.result?.status}`}` : ok ? '' : 'No step ran',
            timeMs: Math.round(performance.now() - t0),
          });
          if (!ok && collection.stopOnFail) stopAll = true;
        }
      } catch (e) {
        patchRow(row.key, { state: 'failed', reason: e instanceof Error ? e.message : String(e), timeMs: Math.round(performance.now() - t0) });
        if (collection.stopOnFail) stopAll = true;
      }
    }
    runningRef.current = false;
    setRun((r) => (r ? { ...r, finishedAt: Date.now(), cancelled: stopRef.current } : r));
  };
  const stop = () => {
    stopRef.current = true;
    invoke('stop_flow').catch(() => {});
  };

  // -------------------------------------------------------------- summary
  const running = !!run && run.finishedAt == null;
  const counts = useMemo(() => {
    const c = { passed: 0, failed: 0, skipped: 0, done: 0 };
    for (const r of run?.rows ?? []) {
      if (r.state === 'passed') c.passed++;
      if (r.state === 'failed') c.failed++;
      if (r.state === 'skipped') c.skipped++;
      if (r.state !== 'queued' && r.state !== 'running') c.done++;
    }
    return c;
  }, [run]);
  const lastByItem = useMemo(() => {
    const m = new Map<string, RunRow[]>();
    for (const r of run?.rows ?? []) m.set(r.itemId, [...(m.get(r.itemId) ?? []), r]);
    return m;
  }, [run]);
  const focusItem = collection.items.find((i) => i.id === focus);
  const sel = [...selected].filter((id) => collection.items.some((i) => i.id === id));
  const who = identities();
  const total = collection.items.filter((i) => i.enabled).length * who.length;
  const pickable = [
    ...docs.filter((d) => d.owner.kind !== 'flow').map((d) => ({ kind: 'request' as const, id: d.id, name: d.name, tag: methodOf(d) })),
    ...flows.map((f) => ({ kind: 'flow' as const, id: f.id, name: f.name, tag: 'FLOW' })),
  ];

  return (
    <div className="coll">
      <div className="coll-head">
        <div className="coll-stats">
          <span>{collection.items.length} items</span>
          {who.length > 1 && <span>× {who.length} sessions</span>}
          {run && (
            <>
              <span className="dotsep" />
              <span className="s-2xx">{counts.passed} passed</span>
              <span className="s-5xx">{counts.failed} failed</span>
              {counts.skipped > 0 && <span className="muted">{counts.skipped} skipped</span>}
              {run.finishedAt && <span className="muted">{((run.finishedAt - run.startedAt) / 1000).toFixed(1)} s</span>}
            </>
          )}
        </div>
        <div className="row gap">
          {sel.length > 0 && !running && (
            <button onClick={() => runItems(sel)}>
              <Icon name="play" size={11} /> Run {sel.length} selected
            </button>
          )}
          {running ? (
            <button className="stop-btn" onClick={stop}>
              <Icon name="stop" size={11} /> Stop
            </button>
          ) : (
            <button className="run-all" disabled={!total} onClick={() => runItems()}>
              <Icon name="play" size={11} /> Run collection {total > 0 && <span className="count-pill">{total}</span>}
            </button>
          )}
        </div>
      </div>

      <div className="coll-grid">
        <section className="panel coll-items">
          <div className="coll-items-head">
            <label className="check" title="Select all">
              <input
                type="checkbox"
                checked={sel.length > 0 && sel.length === collection.items.length}
                onChange={(e) => setSelected(e.target.checked ? new Set(collection.items.map((i) => i.id)) : new Set())}
              />
            </label>
            <strong>Items</strong>
            <span className="grow" />
            <div className="pop-wrap">
              <button className="small" onClick={() => setAdding(!adding)}>
                <Icon name="plus" size={13} /> Add
              </button>
              {adding && (
                <AddPicker
                  items={pickable}
                  onPick={(p) => addRef(p.kind, p.id)}
                  onClose={() => setAdding(false)}
                />
              )}
            </div>
          </div>
          <ul
            className={`coll-list ${dragOver === 'end' ? 'drop-end' : ''}`}
            onDragOver={(e) => {
              if (acceptsDrag(e)) {
                e.preventDefault();
                if (e.target === e.currentTarget) setDragOver('end');
              }
            }}
            onDragLeave={(e) => e.target === e.currentTarget && setDragOver(null)}
            onDrop={(e) => onDrop(e)}
          >
            {collection.items.length === 0 && (
              <li className="coll-empty">
                <Icon name="download" size={20} />
                <span>Drag requests or flows here from the sidebar, or press Add.</span>
              </li>
            )}
            {collection.items.map((it) => {
              const doc = docOf(it);
              const flow = flowOf(it);
              const rows = lastByItem.get(it.id) ?? [];
              const missing = !doc && !flow;
              return (
                <li
                  key={it.id}
                  className={`coll-row ${focus === it.id ? 'on' : ''} ${it.enabled ? '' : 'off'} ${dragOver === it.id ? 'drop-before' : ''}`}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData('application/trident-item', it.id);
                    e.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragOver={(e) => {
                    if (acceptsDrag(e)) {
                      e.preventDefault();
                      setDragOver(it.id);
                    }
                  }}
                  onDrop={(e) => onDrop(e, it.id)}
                  onClick={() => setFocus(it.id)}
                >
                  <span className="grip" aria-hidden>
                    ⋮⋮
                  </span>
                  <input
                    type="checkbox"
                    checked={selected.has(it.id)}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => {
                      const s = new Set(selected);
                      if (e.target.checked) s.add(it.id);
                      else s.delete(it.id);
                      setSelected(s);
                    }}
                  />
                  {it.kind === 'request' ? (
                    <span className={`fn-verb v-${methodOf(doc)}`}>{methodOf(doc)}</span>
                  ) : (
                    <span className="fn-verb v-FLOW">
                      <Icon name="flow" size={11} />
                    </span>
                  )}
                  <div className="coll-name">
                    <span className="ellipsis">{missing ? 'Deleted item' : nameOf(it)}</span>
                    <small className="ellipsis">
                      {doc ? doc.url.replace(/^https?:\/\//, '') : flow ? `${flow.nodes.length} steps` : 'Remove it from the collection'}
                    </small>
                  </div>
                  {it.kind === 'request' && it.checks.length > 0 && <span className="chk-count">{it.checks.length} checks</span>}
                  <span className="row-results">
                    {rows.map((r) => (
                      <span key={r.key} className={`res-dot ${r.state}`} title={`${r.session || 'own session'}: ${r.state}${r.reason ? ` — ${r.reason}` : ''}`} />
                    ))}
                  </span>
                  <button
                    className="icon-btn"
                    title="Run this item"
                    disabled={running || missing}
                    onClick={(e) => {
                      e.stopPropagation();
                      runItems([it.id]);
                    }}
                  >
                    <Icon name="play" size={11} />
                  </button>
                  <label className="mini-switch" title={it.enabled ? 'Included in Run collection' : 'Skipped by Run collection'} onClick={(e) => e.stopPropagation()}>
                    <input type="checkbox" checked={it.enabled} onChange={(e) => setItem(it.id, { enabled: e.target.checked })} />
                    <span />
                  </label>
                  <button
                    className="icon-btn"
                    title="Remove (deletes the request or flow unless another row runs it too)"
                    onClick={async (e) => {
                      e.stopPropagation();
                      if (!(await removeItem(it))) return;
                      if (focus === it.id) setFocus(null);
                    }}
                  >
                    <Icon name="close" size={13} />
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        <aside className="coll-side">
          {focusItem ? (
            <ItemPanel
              item={focusItem}
              name={nameOf(focusItem)}
              onChange={(p) => setItem(focusItem.id, p)}
              onOpen={() => (focusItem.kind === 'request' ? openDoc(focusItem.refId) : openFlow(focusItem.refId))}
              onClose={() => setFocus(null)}
            />
          ) : (
            <div className="card">
              <div className="card-title">Run as</div>
              <p className="hint">Pick sessions to run every item once per identity. With none picked, each request uses its own session.</p>
              <div className="chips">
                {[{ id: NO_SESSION, name: 'anonymous', color: '#71717a' }, ...sessions].map((s) => {
                  const on = collection.sessionIds.includes(s.id);
                  return (
                    <button
                      key={s.id}
                      className={`session-chip ${on ? 'on' : ''}`}
                      style={{ ['--c' as string]: s.color }}
                      onClick={() => set({ sessionIds: on ? collection.sessionIds.filter((x) => x !== s.id) : [...collection.sessionIds, s.id] })}
                    >
                      <i /> {s.name}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {!focusItem && (
            <>
              <div className="card">
                <div className="card-title">Variables</div>
                <p className="hint">
                  Available as <code className="var">{'{{name}}'}</code> in every item. A session variable with the same name wins.
                </p>
                <KVTable rows={collection.vars} onChange={(vars) => set({ vars })} keyPlaceholder="baseUrl" valuePlaceholder="https://staging.example.test" />
              </div>
              <div className="card">
                <label className="switch-row">
                  <input type="checkbox" checked={collection.stopOnFail} onChange={(e) => set({ stopOnFail: e.target.checked })} />
                  <span className="switch" />
                  <span>
                    <strong>Stop on first failure</strong>
                    <span className="hint"> — skip the rest of the run</span>
                  </span>
                </label>
              </div>
            </>
          )}
        </aside>
      </div>

      {run && (
        <section className="panel coll-report">
          <div className="progress">
            <div className="bar">
              <div style={{ width: `${run.rows.length ? (100 * counts.done) / run.rows.length : 0}%` }} className={running ? 'live' : ''} />
            </div>
            <span className="small">
              {counts.done}/{run.rows.length}
              {run.cancelled && ' · stopped'}
            </span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th style={{ width: 28 }} />
                  <th>Item</th>
                  {run.rows.some((r) => r.session) && <th>Session</th>}
                  <th>Status</th>
                  <th>Time</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {run.rows.map((r) => (
                  <Fragment key={r.key}>
                    <tr data-row={r.key} className={expanded === r.key ? 'sel' : ''} onClick={() => setExpanded(expanded === r.key ? null : r.key)}>
                      <td>
                        <StateIcon state={r.state} />
                      </td>
                      <td>
                        {r.kind === 'flow' && <Icon name="flow" size={12} />} {r.name}
                      </td>
                      {run.rows.some((x) => x.session) && (
                        <td>
                          <span className="sdot" style={{ background: who.find((w) => w.label === r.session)?.color ?? '#6b6f76' }} /> {r.session}
                        </td>
                      )}
                      <td>{r.result ? <span className={`status ${statusClass(r.result.status)}`}>{r.result.status ?? 'ERR'}</span> : '—'}</td>
                      <td>{r.timeMs ? `${r.timeMs} ms` : '—'}</td>
                      <td className="reason">
                        {r.state === 'passed'
                          ? r.checks.length
                            ? `${r.checks.length}/${r.checks.length} checks`
                            : r.steps
                              ? `${r.steps.filter((s) => s.state === 'done').length} steps ok`
                              : 'ok'
                          : r.reason}
                      </td>
                    </tr>
                    {expanded === r.key && (
                      <tr className="expand">
                        <td colSpan={6}>
                          <RowDetail row={r} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}

function StateIcon({ state }: { state: RunRow['state'] }) {
  if (state === 'running') return <i className="spinner" style={{ color: 'var(--blue)' }} />;
  return <span className={`state-ico ${state}`}>{state === 'passed' ? '✓' : state === 'failed' ? '✕' : state === 'skipped' ? '–' : '·'}</span>;
}

function RowDetail({ row }: { row: RunRow }) {
  const [step, setStep] = useState<number>(row.steps ? Math.max(0, row.steps.length - 1) : 0);
  const res = row.steps ? row.steps[step]?.result : row.result;
  return (
    <div className="row-detail">
      {row.checks.length > 0 && (
        <div className="check-results">
          {row.checks.map((c) => (
            <span key={c.check.id} className={`pill ${c.ok ? 'good' : 'bad'}`}>
              {c.ok ? '✓' : '✕'} {CHECK_KINDS.find((k) => k.id === c.check.kind)?.label} {c.check.path} {c.check.value} · {c.detail}
            </span>
          ))}
        </div>
      )}
      {row.steps && (
        <div className="step-tabs">
          {row.steps.map((s, i) => (
            <button key={i} className={`small ${i === step ? 'on' : ''}`} onClick={() => setStep(i)}>
              <span className={`tl-dot ${s.state}`} /> {s.name}
            </button>
          ))}
        </div>
      )}
      {row.steps?.[step]?.error && !res && <div className="error-box">{row.steps[step].error}</div>}
      {res ? (
        <div className="row-resp">
          <ResponseView r={res} />
        </div>
      ) : (
        !row.steps?.[step]?.error && <p className="hint pad">{row.reason || 'No response.'}</p>
      )}
    </div>
  );
}

function ItemPanel({ item, name, onChange, onOpen, onClose }: { item: CollectionItem; name: string; onChange: (p: Partial<CollectionItem>) => void; onOpen: () => void; onClose: () => void }) {
  const setCheck = (id: string, p: Partial<Check>) => onChange({ checks: item.checks.map((c) => (c.id === id ? { ...c, ...p } : c)) });
  return (
    <div className="card">
      <div className="row gap">
        <strong className="grow ellipsis">{name}</strong>
        <button className="small" onClick={onOpen}>
          Open
        </button>
        <button className="icon-btn" title="Back to collection settings" onClick={onClose}>
          <Icon name="close" size={14} />
        </button>
      </div>
      {item.kind === 'flow' ? (
        <p className="hint">A flow passes when every enabled step succeeds: no network error, a status under 400, and no GraphQL errors.</p>
      ) : (
        <>
          <div className="card-title">Checks</div>
          <p className="hint">All must pass. Without checks, an item passes when it answers with a status under 400.</p>
          {item.checks.map((c) => {
            const kind = CHECK_KINDS.find((k) => k.id === c.kind)!;
            return (
              <div key={c.id} className="check-row">
                <select value={c.kind} onChange={(e) => setCheck(c.id, { kind: e.target.value as CheckKind })}>
                  {CHECK_KINDS.map((k) => (
                    <option key={k.id} value={k.id}>
                      {k.label}
                    </option>
                  ))}
                </select>
                {kind.needsPath && <input className="mono" placeholder="data.user.role" value={c.path} onChange={(e) => setCheck(c.id, { path: e.target.value })} />}
                {c.kind !== 'jsonExists' && <input className="mono" placeholder={kind.placeholder} value={c.value} onChange={(e) => setCheck(c.id, { value: e.target.value })} />}
                <button className="icon-btn" title="Remove check" onClick={() => onChange({ checks: item.checks.filter((x) => x.id !== c.id) })}>
                  <Icon name="close" size={13} />
                </button>
              </div>
            );
          })}
          <div className="row gap wrap">
            <button className="small" onClick={() => onChange({ checks: [...item.checks, { id: uid(), kind: 'status', path: '', value: '200' }] })}>
              <Icon name="plus" size={13} /> Add check
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function AddPicker({
  items,
  onPick,
  onClose,
}: {
  items: { kind: 'request' | 'flow'; id: string; name: string; tag: string }[];
  onPick: (p: { kind: 'request' | 'flow'; id: string }) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const list = items.filter((i) => !q || i.name.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="pop add-pop">
      <input autoFocus placeholder="Search requests and flows" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && onClose()} />
      <ul>
        {list.length === 0 && <li className="hint">Nothing matches</li>}
        {list.map((i) => (
          <li key={i.kind + i.id} onClick={() => onPick(i)}>
            <span className={`fn-verb v-${i.tag}`}>{i.tag === 'FLOW' ? <Icon name="flow" size={11} /> : i.tag}</span>
            <span className="ellipsis">{i.name}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
