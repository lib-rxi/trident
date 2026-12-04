import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { GraphQLSchema } from 'graphql';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import markUrl from './assets/mark.png';
import { CodeEditor } from './components/CodeEditor';
import { CollectionView } from './components/CollectionView';
import { ConsolePanel } from './components/ConsolePanel';
import { FlowView, primeFlowRun } from './components/FlowView';
import { FuzzPanel } from './components/FuzzPanel';
import { GraphqlPanel } from './components/GraphqlPanel';
import { Icon } from './components/Icon';
import { KVTable } from './components/KVTable';
import { Results, ResponseView, type RunState } from './components/Results';
import { SessionEditor } from './components/SessionsView';
import { SettingsModal } from './components/SettingsModal';
import { SessionsCtx } from './ctx';
import { newCollection, newItem, type Collection } from './collections';
import { getChildren, getEntry, useConsole, type ConsoleEntry, type ConsoleSource } from './console';
import { newFlow, type Flow, type StepState } from './flows';
import { introspectionBody, schemaFromResponse } from './graphql';
import { autoHeaders, UA_PRESETS } from './headers';
import { getActiveField } from './markable';
import { buildTemplate, emptyMarker, nextMarkerName, parseValues, totalRequests, usedMarkers } from './request';
import { NO_SESSION, anonymousVariant, newSession, sessionSummary, toVariant, type Session, type Variant } from './sessions';
import { DEFAULT_SETTINGS, METHODS, newDoc, uid, type BodyKind, type FuzzDone, type FuzzResult, type Method, type ReqDoc, type Settings } from './types';

function usePersisted<T>(key: string, init: () => T): [T, (v: T | ((p: T) => T)) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      if (raw) return JSON.parse(raw) as T;
    } catch {
      /* storage unavailable */
    }
    return init();
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(v));
    } catch {
      /* storage unavailable */
    }
  }, [key, v]);
  return [v, setV];
}

const COMMON_HEADERS = ['Authorization', 'Cookie', 'X-Api-Key', 'X-Forwarded-For', 'X-Real-IP', 'X-Requested-With', 'Origin', 'Referer', 'Accept', 'Content-Type', 'User-Agent', 'If-None-Match', 'X-CSRF-Token'];
const BODY_KINDS: { id: BodyKind; label: string }[] = [
  { id: 'none', label: 'None' },
  { id: 'json', label: 'JSON' },
  { id: 'graphql', label: 'GraphQL' },
  { id: 'form', label: 'Form' },
  { id: 'xml', label: 'XML' },
  { id: 'text', label: 'Text' },
];

type ReqTab = 'params' | 'headers' | 'body' | 'fuzz';
type View =
  | { kind: 'request' }
  | { kind: 'session'; id: string }
  | { kind: 'flow'; id: string; focus?: { nodeId: string | null; nonce: number } }
  | { kind: 'collection'; id: string; focus?: { itemId: string; runId: string; nonce: number } };

function graphqlStarter(): ReqDoc {
  return {
    ...newDoc('GraphQL example'),
    method: 'POST',
    url: 'https://countries.trevorblades.com/graphql',
    bodyKind: 'graphql',
    gql: {
      query: 'query Country($code: ID!) {\n  country(code: $code) {\n    name\n    capital\n    currency\n  }\n}\n',
      variables: '{\n  "code": "§code§"\n}',
      operationName: 'Country',
    },
    markers: { code: { values: 'US\nIN\nGB\nJP\nXX\n', default: 'US', encoding: 'auto' } },
  };
}

/** Fills fields added in later versions into docs saved by older ones. */
const upgrade = (d: ReqDoc): ReqDoc => ({ ...d, sessionId: d.sessionId ?? null, fuzzSessions: d.fuzzSessions ?? [] });

export default function App() {
  const [rawDocs, setDocs] = usePersisted<ReqDoc[]>('trident.docs', () => [newDoc('REST example'), graphqlStarter()]);
  const docs = useMemo(() => rawDocs.map(upgrade), [rawDocs]);
  const [activeId, setActiveId] = usePersisted<string>('trident.active', () => '');
  const [sessions, setSessions] = usePersisted<Session[]>('trident.sessions', () => []);
  const [flows, setFlows] = usePersisted<Flow[]>('trident.flows', () => []);
  const [openFlows, setOpenFlows] = useState(true);
  const [collections, setCollections] = usePersisted<Collection[]>('trident.collections', () => []);
  const [openColls, setOpenColls] = useState(true);
  const [collDrop, setCollDrop] = useState<string | null>(null);
  const [settings, setSettings] = usePersisted<Settings>('trident.settings', () => DEFAULT_SETTINGS);
  const [query, setQuery] = useState('');
  const [openReq, setOpenReq] = useState(true);
  const [openSess, setOpenSess] = useState(true);
  const [collapsed, setCollapsed] = usePersisted<boolean>('trident.sidebarCollapsed', () => false);
  const searchRef = useRef<HTMLInputElement>(null);
  const [view, setView] = useState<View>({ kind: 'request' });
  const [tab, setTab] = useState<ReqTab>('params');
  const [resTab, setResTab] = useState<'response' | 'fuzz'>('fuzz');
  const [showSettings, setShowSettings] = useState(false);
  /** Last single response per request. */
  const [singles, setSingles] = useState<Record<string, FuzzResult>>({});
  const [consoleOpen, setConsoleOpen] = usePersisted<boolean>('trident.consoleOpen', () => false);
  const [consoleH, setConsoleH] = usePersisted<number>('trident.consoleHeight', () => 380);
  const con = useConsole();
  const seenAt = useRef(Date.now());
  useEffect(() => {
    if (consoleOpen) seenAt.current = Date.now();
  });
  const unseenErrors = useMemo(() => {
    if (consoleOpen) return 0;
    return con.entries.filter((e) => e.ts > seenAt.current && ((e.kind === 'request' && (e.result?.status == null || e.result.status >= 500)) || (e.kind === 'log' && e.level === 'error'))).length;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [con.entries, consoleOpen]);
  const [sending, setSending] = useState(false);
  const [run, setRun] = useState<RunState | null>(null);
  const [results, setResults] = useState<FuzzResult[]>([]);
  const [schemas, setSchemas] = useState<Record<string, GraphQLSchema>>({});
  const [schemaErr, setSchemaErr] = useState<string | null>(null);
  const [schemaLoading, setSchemaLoading] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [, tick] = useState(0);

  const doc = docs.find((d) => d.id === activeId) ?? docs[0];
  const single = singles[doc.id] ?? null;
  const setDoc = useCallback((d: ReqDoc) => setDocs((all) => all.map((x) => (x.id === d.id ? d : x))), [setDocs]);
  const allSettings = { ...DEFAULT_SETTINGS, ...settings };
  const updateSession = useCallback((s: Session) => setSessions((all) => all.map((x) => (x.id === s.id ? s : x))), [setSessions]);
  const activeSession = sessions.find((s) => s.id === doc.sessionId) ?? null;

  // --- fuzz event stream (batched into animation frames) ---
  const runIdRef = useRef<string | null>(null);
  const buffer = useRef<FuzzResult[]>([]);
  useEffect(() => {
    let raf = 0;
    const flush = () => {
      raf = 0;
      const batch = buffer.current;
      buffer.current = [];
      if (batch.length) setResults((r) => r.concat(batch));
    };
    const un1 = listen<FuzzResult>('fuzz://result', (e) => {
      if (e.payload.runId !== runIdRef.current) return;
      buffer.current.push(e.payload);
      if (!raf) raf = requestAnimationFrame(flush);
    });
    const un2 = listen<FuzzDone>('fuzz://done', (e) => {
      if (e.payload.runId !== runIdRef.current) return;
      flush();
      setRun((r) => (r ? { ...r, finishedAt: Date.now(), cancelled: e.payload.cancelled, error: e.payload.error } : r));
    });
    return () => {
      un1.then((f) => f()).catch(() => {});
      un2.then((f) => f()).catch(() => {});
    };
  }, []);
  useEffect(() => {
    if (!run || run.finishedAt) return;
    const t = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(t);
  }, [run]);

  const flash = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  };

  const variantsFor = (d: ReqDoc, forFuzz: boolean): Variant[] => {
    const picked = forFuzz ? d.fuzzSessions.filter((id) => id === NO_SESSION || sessions.some((s) => s.id === id)) : [];
    if (picked.length) return picked.map((id) => (id === NO_SESSION ? anonymousVariant() : toVariant(sessions.find((s) => s.id === id)!)));
    const s = sessions.find((x) => x.id === d.sessionId);
    return s ? [toVariant(s)] : [];
  };

  const job = (d: ReqDoc, runId: string, forFuzz: boolean, s: Settings = allSettings, source: ConsoleSource | null = null) => {
    const names = usedMarkers(d);
    return {
      runId,
      request: buildTemplate(d),
      markers: names.map((n) => {
        const m = d.markers[n] ?? emptyMarker();
        return { name: n, default: m.default, values: parseValues(m.values), encoding: m.encoding };
      }),
      mode: d.mode,
      settings: s,
      variants: variantsFor(d, forFuzz),
      console: source,
    };
  };

  const sendOnce = async () => {
    setSending(true);
    setResTab('response');
    try {
      const d = doc;
      const r = await invoke<FuzzResult>('send_once', { job: job(d, 'single', false, allSettings, { kind: 'request', label: d.name, docId: d.id, snapshot: d }) });
      setSingles((m) => ({ ...m, [d.id]: r }));
    } catch (e) {
      flash(String(e));
    } finally {
      setSending(false);
    }
  };

  const startFuzz = async () => {
    const runId = uid();
    try {
      runIdRef.current = runId;
      buffer.current = [];
      setResults([]);
      setResTab('fuzz');
      const total = await invoke<number>('start_fuzz', { job: job(doc, runId, true, allSettings, { kind: 'fuzz', label: `Fuzz · ${doc.name}`, docId: doc.id, runId }) });
      setRun({ runId, total, startedAt: Date.now(), finishedAt: null, cancelled: false, error: null });
    } catch (e) {
      runIdRef.current = null;
      flash(String(e));
      setTab('fuzz');
    }
  };
  const stopFuzz = () => invoke('stop_fuzz');

  const fetchSchema = async () => {
    setSchemaLoading(true);
    setSchemaErr(null);
    try {
      const introspect: ReqDoc = { ...doc, method: 'POST', bodyKind: 'json', body: introspectionBody() };
      const r = await invoke<FuzzResult>('send_once', { job: job(introspect, 'schema', false, { ...allSettings, bodyPreviewBytes: 64 * 1024 * 1024 }, { kind: 'schema', label: `${doc.name} · schema`, docId: doc.id }) });
      if (r.error) throw new Error(r.error);
      setSchemas((s) => ({ ...s, [doc.id]: schemaFromResponse(r.body) }));
    } catch (e) {
      setSchemaErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSchemaLoading(false);
    }
  };

  const markSelection = useCallback(() => {
    const f = getActiveField();
    if (!f) return flash('Click into the URL, a param, a header or the body first, then select the part to fuzz.');
    const sel = f.getSel();
    const name = nextMarkerName([...Object.keys(doc.markers), ...usedMarkers(doc)]);
    setDoc({ ...doc, markers: { ...doc.markers, [name]: emptyMarker(sel.text) } });
    f.replace(sel.from, sel.to, `§${name}§`);
    f.focus();
  }, [doc, setDoc]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        markSelection();
      } else if (mod && e.key === 'Enter') {
        e.preventDefault();
        if (e.shiftKey) startFuzz();
        else sendOnce();
      } else if (mod && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setCollapsed((c) => !c);
      } else if (mod && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        setConsoleOpen((o) => !o);
      } else if (mod && e.key === ',') {
        e.preventDefault();
        setShowSettings(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const variantCount = Math.max(1, variantsFor(doc, true).length);
  const total = useMemo(() => {
    const n = totalRequests(doc, 0) * variantCount;
    return allSettings.maxRequests > 0 ? Math.min(n, allSettings.maxRequests) : n;
  }, [doc, allSettings.maxRequests, variantCount]);
  const markerCount = usedMarkers(doc).length;
  const running = !!run && run.finishedAt == null;
  const auto = autoHeaders(doc);
  const overridden = new Set(doc.headers.filter((h) => h.enabled).map((h) => h.key.trim().toLowerCase()));

  const addDoc = (d: ReqDoc) => {
    setDocs([...docs, d]);
    setActiveId(d.id);
    setView({ kind: 'request' });
  };
  const addSession = () => {
    const s = newSession(`user ${sessions.length + 1}`, 'bearer', sessions.length);
    setSessions([...sessions, s]);
    setOpenSess(true);
    setView({ kind: 'session', id: s.id });
  };
  const editingSession = view.kind === 'session' ? sessions.find((s) => s.id === view.id) : undefined;
  const editingFlow = view.kind === 'flow' ? flows.find((f) => f.id === view.id) : undefined;
  const addFlow = () => {
    const f = newFlow(`Flow ${flows.length + 1}`);
    setFlows([...flows, f]);
    setOpenFlows(true);
    setView({ kind: 'flow', id: f.id });
  };
  const editingColl = view.kind === 'collection' ? collections.find((c) => c.id === view.id) : undefined;
  const addCollection = () => {
    const c = newCollection(`Collection ${collections.length + 1}`);
    setCollections([...collections, c]);
    setOpenColls(true);
    setView({ kind: 'collection', id: c.id });
  };
  const updateCollection = useCallback((c: Collection) => setCollections((all) => all.map((x) => (x.id === c.id ? c : x))), [setCollections]);
  /** Drop a dragged request or flow onto a collection in the sidebar. */
  const dropOnCollection = (e: React.DragEvent, c: Collection) => {
    setCollDrop(null);
    const doc = e.dataTransfer.getData('application/trident-doc');
    const fl = e.dataTransfer.getData('application/trident-flow');
    if (!doc && !fl) return;
    e.preventDefault();
    updateCollection({ ...c, items: [...c.items, doc ? newItem('request', doc) : newItem('flow', fl)] });
    flash(`Added to ${c.name}`);
  };
  /** The console's Open button: show an entry where it came from. */
  const openEntry = async (e: ConsoleEntry) => {
    const src = e.source;
    const full = e.light ? (await getEntry(e.id)) ?? e : e;
    const nonce = Date.now();
    if (src.kind === 'request' || src.kind === 'schema' || src.kind === 'fuzz') {
      let id = src.docId;
      if (!docs.some((d) => d.id === id)) {
        if (src.kind !== 'request' || !src.snapshot) return flash('That request was deleted.');
        setDocs((all) => [...all, src.snapshot]);
        flash('Restored the deleted request from the console.');
        id = src.snapshot.id;
      }
      setActiveId(id);
      setView({ kind: 'request' });
      if (src.kind === 'fuzz') {
        setResTab('fuzz');
        if (src.runId !== runIdRef.current) flash('A newer fuzz run replaced these results.');
      } else if (full.result) {
        const r = full.result;
        setSingles((m) => ({ ...m, [id]: r }));
        setResTab('response');
      }
      return;
    }
    if (src.kind === 'collection') {
      if (!collections.some((c) => c.id === src.collectionId)) return flash('That collection was deleted.');
      setView({ kind: 'collection', id: src.collectionId, focus: { itemId: src.itemId, runId: src.runId, nonce } });
      return;
    }
    // flow: rebuild the run from the console so the canvas shows these results
    if (!flows.some((f) => f.id === src.flowId)) return flash('That flow was deleted.');
    const groupId = e.kind === 'group' ? e.id : e.parent;
    if (groupId) {
      const kids = await getChildren(groupId);
      const steps: Record<string, StepState> = {};
      const order: string[] = [];
      for (const k of kids) {
        const node = k.source.kind === 'flow' ? k.source.nodeId : undefined;
        if (!node) continue;
        if (!order.includes(node)) order.push(node);
        const prev = steps[node] ?? { state: 'failed' as const, result: null, outputs: {}, inputs: {}, error: null };
        if (k.kind === 'request' && k.result) {
          const ok = k.result.status != null && k.result.status < 400 && !k.result.error;
          steps[node] = { ...prev, state: ok ? 'done' : 'failed', result: k.result, error: k.result.error };
        } else if (k.kind === 'log' && k.message) {
          const m = k.message.match(/: extracted (.+?) = ([\s\S]*)$/);
          if (m) steps[node] = { ...prev, outputs: { ...prev.outputs, [m[1]]: m[2] } };
          else if (k.level === 'error') steps[node] = { ...prev, state: 'failed', error: k.message.replace(/^[^:]*: /, '') };
        }
      }
      primeFlowRun(src.flowId, steps, order);
    }
    setView({ kind: 'flow', id: src.flowId, focus: { nodeId: src.nodeId ?? null, nonce } });
  };

  /** Sends a logged request again exactly as it went out. */
  const replay = async (e: ConsoleEntry) => {
    const full = e.light ? (await getEntry(e.id)) ?? e : e;
    const r = full.result;
    if (!r) return;
    try {
      const out = await invoke<FuzzResult>('send_once', {
        job: {
          runId: 'replay',
          request: { method: r.method, url: r.url, headers: r.requestHeaders.map(([key, value]) => ({ key, value })), body: r.requestBody },
          markers: [],
          mode: 'sniper',
          settings: allSettings,
          variants: [],
          console: { ...full.source, label: `${full.label} (replay)` },
        },
      });
      flash(`Replayed: ${out.status ?? out.error ?? 'no response'}`);
    } catch (err) {
      flash(String(err));
    }
  };

  const updateFlow = useCallback((f: Flow) => setFlows((all) => all.map((x) => (x.id === f.id ? f : x))), [setFlows]);

  return (
    <SessionsCtx.Provider value={{ sessions, update: updateSession }}>
      <div className="app">
        <div className="glow" />
        {/* ------------------------------------------------ sidebar */}
        <aside className={`sidebar ${collapsed ? 'collapsed' : ''}`}>
          <div className="team">
            <button className="team-logo" title={collapsed ? 'Expand sidebar (⌘B)' : 'Trident'} onClick={() => collapsed && setCollapsed(false)}>
              <img src={markUrl} alt="" />
            </button>
            <div className="team-text">
              <small>Workspace</small>
              <strong>Trident</strong>
            </div>
            <button className="icon-btn collapse-btn" title="Collapse sidebar (⌘B)" onClick={() => setCollapsed(true)}>
              <Icon name="sidebar" size={17} />
            </button>
          </div>

          <label
            className="search"
            title="Search"
            onClick={() => {
              if (collapsed) {
                setCollapsed(false);
                setTimeout(() => searchRef.current?.focus(), 0);
              }
            }}
          >
            <Icon name="search" size={17} />
            <input ref={searchRef} placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)} spellCheck={false} />
          </label>


          <div className="side-scroll">
            <div className="section">
              <div className="section-head">
                <button className="chev" title={openColls ? 'Hide collections' : 'Show collections'} onClick={() => setOpenColls(!openColls)}>
                  <Icon name={openColls ? 'chevdown' : 'chevron'} size={14} />
                </button>
                <button className={`nav-main ${view.kind === 'collection' ? 'on' : ''}`} title="Collections" onClick={() => (collections.length ? setView({ kind: 'collection', id: collections[0].id }) : addCollection())}>
                  <Icon name="collection" size={18} /> <span className="label">Collections</span>
                  {collections.length > 0 && <span className="nav-count">{collections.length}</span>}
                </button>
                <span className="row-actions">
                  <button className="icon-btn" title="New collection" onClick={addCollection}>
                  <Icon name="plus" size={15} />
                </button>
                </span>
              </div>
              {openColls && (
                <ul className="tree">
                  {collections.length === 0 && (
                    <li className="tree-empty" onClick={addCollection}>
                      <Icon name="plus" size={14} /> Group requests and flows
                    </li>
                  )}
                  {collections
                    .filter((c) => !query || c.name.toLowerCase().includes(query.toLowerCase()))
                    .map((c) => (
                      <li
                        key={c.id}
                        className={`${view.kind === 'collection' && view.id === c.id ? 'on' : ''} ${collDrop === c.id ? 'drop-target' : ''}`}
                        onClick={() => setView({ kind: 'collection', id: c.id })}
                        onDragOver={(e) => {
                          if (e.dataTransfer.types.includes('application/trident-doc') || e.dataTransfer.types.includes('application/trident-flow')) {
                            e.preventDefault();
                            setCollDrop(c.id);
                          }
                        }}
                        onDragLeave={() => setCollDrop(null)}
                        onDrop={(e) => dropOnCollection(e, c)}
                        title="Drop requests or flows here to add them"
                      >
                        <Icon name="collection" size={14} />
                        <span className="tree-name">{c.name}</span>
                        <span className="tree-meta">{c.items.length}</span>
                        <span className="li-actions">
                          <button
                            className="icon-btn"
                            title="Delete collection"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (!confirm(`Delete collection "${c.name}"? Its requests and flows are kept.`)) return;
                              setCollections(collections.filter((x) => x.id !== c.id));
                              if (view.kind === 'collection' && view.id === c.id) setView({ kind: 'request' });
                            }}
                          >
                            <Icon name="trash" size={13} />
                          </button>
                        </span>
                      </li>
                    ))}
                </ul>
              )}
            </div>
            <div className="section">
              <div className="section-head">
                <button className="chev" title={openReq ? 'Hide requests' : 'Show requests'} onClick={() => setOpenReq(!openReq)}>
                  <Icon name={openReq ? 'chevdown' : 'chevron'} size={14} />
                </button>
                <button className={`nav-main ${view.kind === 'request' ? 'on' : ''}`} title="Requests" onClick={() => setView({ kind: 'request' })}>
                  <Icon name="requests" size={18} /> <span className="label">Requests</span>
                </button>
                <span className="row-actions">
                  <button className="icon-btn" title="New REST request" onClick={() => addDoc(newDoc())}>
                  <Icon name="plus" size={15} />
                </button>
                  <button className="icon-btn" title="New GraphQL request" onClick={() => addDoc(graphqlStarter())}>
                  <span className="gql-mini">GQL</span>
                </button>
                </span>
              </div>
              {openReq && (
                <ul className="tree">
                  {docs
                    .filter((d) => !query || d.name.toLowerCase().includes(query.toLowerCase()) || d.url.toLowerCase().includes(query.toLowerCase()))
                    .map((d) => (
                      <li
                        key={d.id}
                        draggable
                        onDragStart={(e) => {
                          e.dataTransfer.setData('application/trident-doc', d.id);
                          e.dataTransfer.effectAllowed = 'copy';
                        }}
                        title="Drag onto a flow canvas or a collection"
                        className={d.id === doc.id && view.kind === 'request' ? 'on' : ''}
                        onClick={() => (setActiveId(d.id), setView({ kind: 'request' }))}
                      >
                        <Icon name={d.bodyKind === 'graphql' ? 'graphql' : 'rest'} size={14} className={`req-kind ${d.bodyKind === 'graphql' ? 'gql' : 'rest'}`} />
                        <span className={`verb v-${d.bodyKind === 'graphql' ? 'GQL' : d.method}`}>{d.bodyKind === 'graphql' ? 'GQL' : d.method}</span>
                        <span className="tree-name">{d.name}</span>
                        <span className="li-actions">
                          <button className="icon-btn" title="Duplicate" onClick={(e) => (e.stopPropagation(), addDoc({ ...structuredClone(d), id: uid(), name: d.name + ' copy' }))}>
                            <Icon name="copy" size={13} />
                          </button>
                          <button
                            className="icon-btn"
                            title="Delete"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (docs.length > 1 && confirm(`Delete "${d.name}"?`)) setDocs(docs.filter((x) => x.id !== d.id));
                            }}
                          >
                            <Icon name="trash" size={13} />
                          </button>
                        </span>
                      </li>
                    ))}
                </ul>
              )}
            </div>

            <div className="section">
              <div className="section-head">
                <button className="chev" title={openSess ? 'Hide sessions' : 'Show sessions'} onClick={() => setOpenSess(!openSess)}>
                  <Icon name={openSess ? 'chevdown' : 'chevron'} size={14} />
                </button>
                <button className={`nav-main ${view.kind === 'session' ? 'on' : ''}`} title="Sessions" onClick={() => (sessions.length ? setView({ kind: 'session', id: sessions[0].id }) : addSession())}>
                  <Icon name="sessions" size={18} /> <span className="label">Sessions</span>
                  {sessions.length > 0 && <span className="nav-count">{sessions.length}</span>}
                </button>
                <span className="row-actions">
                  <button className="icon-btn" title="New session" onClick={addSession}>
                  <Icon name="plus" size={15} />
                </button>
                </span>
              </div>
              {openSess && (
                <ul className="tree">
                  {sessions.length === 0 && (
                    <li className="tree-empty" onClick={addSession}>
                      <Icon name="plus" size={14} /> Add a token or cookie
                    </li>
                  )}
                  {sessions
                    .filter((s) => !query || s.name.toLowerCase().includes(query.toLowerCase()))
                    .map((s) => (
                      <li key={s.id} className={view.kind === 'session' && view.id === s.id ? 'on' : ''} onClick={() => setView({ kind: 'session', id: s.id })}>
                        <span className="sdot lg" style={{ background: s.color }} />
                        <span className="tree-name">{s.name}</span>
                        <span className="tree-meta">{s.kind}</span>
                      </li>
                    ))}
                </ul>
              )}
            </div>
            <div className="section">
              <div className="section-head">
                <button className="chev" title={openFlows ? 'Hide flows' : 'Show flows'} onClick={() => setOpenFlows(!openFlows)}>
                  <Icon name={openFlows ? 'chevdown' : 'chevron'} size={14} />
                </button>
                <button className={`nav-main ${view.kind === 'flow' ? 'on' : ''}`} title="Flows" onClick={() => (flows.length ? setView({ kind: 'flow', id: flows[0].id }) : addFlow())}>
                  <Icon name="flow" size={18} /> <span className="label">Flows</span>
                  {flows.length > 0 && <span className="nav-count">{flows.length}</span>}
                </button>
                <span className="row-actions">
                  <button className="icon-btn" title="New flow" onClick={addFlow}>
                  <Icon name="plus" size={15} />
                </button>
                </span>
              </div>
              {openFlows && (
                <ul className="tree">
                  {flows.length === 0 && (
                    <li className="tree-empty" onClick={addFlow}>
                      <Icon name="plus" size={14} /> Chain requests together
                    </li>
                  )}
                  {flows
                    .filter((f) => !query || f.name.toLowerCase().includes(query.toLowerCase()))
                    .map((f) => (
                      <li
                        key={f.id}
                        draggable
                        onDragStart={(e) => {
                          e.dataTransfer.setData('application/trident-flow', f.id);
                          e.dataTransfer.effectAllowed = 'copy';
                        }}
                        className={view.kind === 'flow' && view.id === f.id ? 'on' : ''}
                        onClick={() => setView({ kind: 'flow', id: f.id })}
                      >
                        <Icon name="flow" size={14} />
                        <span className="tree-name">{f.name}</span>
                        <span className="tree-meta">{f.nodes.length}</span>
                        <span className="li-actions">
                          <button
                            className="icon-btn"
                            title="Delete flow"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (!confirm(`Delete flow "${f.name}"? Its requests stay in your list.`)) return;
                              setFlows(flows.filter((x) => x.id !== f.id));
                              if (view.kind === 'flow' && view.id === f.id) setView({ kind: 'request' });
                            }}
                          >
                            <Icon name="trash" size={13} />
                          </button>
                        </span>
                      </li>
                    ))}
                </ul>
              )}
            </div>
          </div>

          <div className="side-foot">
            <span className="pulse-dot" />
            {allSettings.concurrency}× parallel · {allSettings.delayMs} ms gap{allSettings.jitterMs ? ` ±${allSettings.jitterMs}` : ''}
            {allSettings.proxy && ' · proxy'}
          </div>
        </aside>
        {/* ------------------------------------------------ main */}
        <main>
          <div className="top-row">
            <div className="crumbs">
              <Icon name="home" size={16} />
              <Icon name="chevron" size={13} />
              {view.kind === 'collection' && editingColl ? (
                <>
                  <span>Collections</span>
                  <Icon name="chevron" size={13} />
                  <input className="crumb-input" value={editingColl.name} spellCheck={false} onChange={(e) => updateCollection({ ...editingColl, name: e.target.value })} />
                </>
              ) : view.kind === 'flow' && editingFlow ? (
                <>
                  <span>Flows</span>
                  <Icon name="chevron" size={13} />
                  <input className="crumb-input" value={editingFlow.name} spellCheck={false} onChange={(e) => updateFlow({ ...editingFlow, name: e.target.value })} />
                </>
              ) : view.kind === 'session' && editingSession ? (
                <>
                  <span>Sessions</span>
                  <Icon name="chevron" size={13} />
                  <span className="crumb-on">{editingSession.name}</span>
                </>
              ) : (
                <>
                  <span>Requests</span>
                  <Icon name="chevron" size={13} />
                  <span className="crumb-on">{doc.bodyKind === 'graphql' ? 'GraphQL' : 'REST'}</span>
                </>
              )}
            </div>
            <span className="grow" />
            <button className={`top-icon cn-toggle ${consoleOpen ? 'on' : ''}`} title="Console (⌘J)" onClick={() => setConsoleOpen(!consoleOpen)}>
              <Icon name="terminal" size={18} />
              {unseenErrors > 0 && <span className="n">{unseenErrors > 99 ? '99+' : unseenErrors}</span>}
            </button>
            <button className="top-icon" title="Settings (⌘,)" onClick={() => setShowSettings(true)}>
              <Icon name="settings" size={18} />
            </button>
          </div>
          {view.kind === 'collection' && editingColl ? (
            <CollectionView
              collection={editingColl}
              onChange={updateCollection}
              docs={docs}
              flows={flows}
              sessions={sessions}
              settings={allSettings}
              openDoc={(id) => (setActiveId(id), setView({ kind: 'request' }))}
              openFlow={(id) => setView({ kind: 'flow', id })}
              consoleFocus={view.focus}
              toast={flash}
            />
          ) : view.kind === 'flow' && editingFlow ? (
            <FlowView
              flow={editingFlow}
              onChange={updateFlow}
              docs={docs}
              sessions={sessions}
              settings={allSettings}
              addDocs={(ds) => setDocs((all) => [...all, ...ds])}
              updateDoc={setDoc}
              openDoc={(id) => (setActiveId(id), setView({ kind: 'request' }))}
              toast={flash}
              focus={view.focus}
            />
          ) : view.kind === 'session' && editingSession ? (
            <div className="session-page">
              <SessionEditor
                s={editingSession}
                onChange={updateSession}
                onDelete={() => {
                  if (!confirm(`Delete session "${editingSession.name}"?`)) return;
                  setSessions(sessions.filter((s) => s.id !== editingSession.id));
                  setView({ kind: 'request' });
                }}
              />
            </div>
          ) : (
            <>
              <header className="page-head">
                <div className="title-row">
                  <input className="page-title" value={doc.name} spellCheck={false} onChange={(e) => setDoc({ ...doc, name: e.target.value })} />
                  <div className="session-select" style={{ ['--c' as string]: activeSession?.color ?? '#6b6f76' }}>
                    <span className="sdot" style={{ background: 'var(--c)' }} />
                    <select value={doc.sessionId ?? ''} onChange={(e) => setDoc({ ...doc, sessionId: e.target.value || null })}>
                      <option value="">No session</option>
                      {sessions.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </header>

              <div className="command">
                <select className={`method v-${doc.method}`} value={doc.method} onChange={(e) => setDoc({ ...doc, method: e.target.value as Method })}>
                  {METHODS.map((m) => (
                    <option key={m}>{m}</option>
                  ))}
                </select>
                <div className="url">
                  <CodeEditor single value={doc.url} onChange={(url) => setDoc({ ...doc, url })} onEnter={sendOnce} placeholder="https://api.example.com/users/§id§" />
                </div>
                <button className="mark-btn" title="Wrap the selected text in a fuzz variable (⌘⇧M)" onMouseDown={(e) => e.preventDefault()} onClick={markSelection}>
                  <span>§</span> Mark
                </button>
                <button className="send-btn" onClick={sendOnce} disabled={sending} title="Send once (⌘↵)">
                  <Icon name="send" size={14} /> {sending ? 'Sending' : 'Send'}
                </button>
                {running ? (
                  <button className="stop-btn" onClick={stopFuzz}>
                    <Icon name="stop" size={12} /> Stop
                  </button>
                ) : (
                  <button className="fuzz-btn" onClick={startFuzz} disabled={markerCount === 0 && variantCount < 2} title="Start fuzzing (⌘⇧↵)">
                    <Icon name="play" size={12} /> Fuzz
                    {(markerCount > 0 || variantCount > 1) && <span className="count-pill">{total.toLocaleString()}</span>}
                  </button>
                )}
              </div>

              <div className="workspace">
                <section className="panel">
                  <div className="pills">
                    {(['params', 'headers', 'body', 'fuzz'] as ReqTab[]).map((t) => {
                      const n =
                        t === 'params'
                          ? doc.params.filter((p) => p.enabled && p.key).length
                          : t === 'headers'
                            ? doc.headers.filter((h) => h.enabled && h.key).length + auto.filter((a) => !overridden.has(a.key.toLowerCase())).length
                            : t === 'fuzz'
                              ? markerCount
                              : 0;
                      return (
                        <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
                          {t === 'body' && doc.bodyKind === 'graphql' ? 'GraphQL' : t[0].toUpperCase() + t.slice(1)}
                          {n > 0 && <span className={`n ${t === 'fuzz' ? 'hot' : ''}`}>{n}</span>}
                        </button>
                      );
                    })}
                  </div>

                  <div className="panel-body">
                    {tab === 'params' && (
                      <>
                        <p className="hint">Appended to the URL. Values are URL-encoded; §markers§ are encoded per payload.</p>
                        <KVTable rows={doc.params} onChange={(params) => setDoc({ ...doc, params })} />
                      </>
                    )}

                    {tab === 'headers' && (
                      <>
                        <KVTable rows={doc.headers} onChange={(headers) => setDoc({ ...doc, headers })} keyPlaceholder="Header" suggestions={COMMON_HEADERS} />
                        {activeSession && (
                          <div className="session-note" style={{ ['--c' as string]: activeSession.color }}>
                            <Icon name="user" size={13} /> Auth comes from session <strong>{activeSession.name}</strong> — {sessionSummary(activeSession)}
                          </div>
                        )}
                        <div className="card">
                          <label className="switch-row">
                            <input type="checkbox" checked={doc.auto.enabled} onChange={(e) => setDoc({ ...doc, auto: { ...doc.auto, enabled: e.target.checked } })} />
                            <span className="switch" />
                            <span>
                              <strong>Auto headers</strong> <span className="hint">— look like legitimate client traffic</span>
                            </span>
                          </label>
                          {doc.auto.enabled && (
                            <>
                              <div className="row gap wrap">
                                <select value={doc.auto.uaPreset} onChange={(e) => setDoc({ ...doc, auto: { ...doc.auto, uaPreset: e.target.value } })}>
                                  {Object.entries(UA_PRESETS).map(([k, p]) => (
                                    <option key={k} value={k}>
                                      {p.label}
                                    </option>
                                  ))}
                                </select>
                                {doc.auto.uaPreset === 'custom' && (
                                  <input className="grow" placeholder="Custom User-Agent" value={doc.auto.customUa} onChange={(e) => setDoc({ ...doc, auto: { ...doc.auto, customUa: e.target.value } })} />
                                )}
                                <label className="check">
                                  <input type="checkbox" checked={doc.auto.browserLike} onChange={(e) => setDoc({ ...doc, auto: { ...doc.auto, browserLike: e.target.checked } })} />
                                  Browser fetch headers
                                </label>
                              </div>
                              <div className="auto-list">
                                {auto.map((h) => {
                                  const off = overridden.has(h.key.toLowerCase());
                                  return (
                                    <div key={h.key} className={off ? 'struck' : ''}>
                                      <span>{h.key}</span>
                                      <code>{h.value}</code>
                                      <em>{off ? 'overridden' : h.why}</em>
                                    </div>
                                  );
                                })}
                                <div className="dim">
                                  <span>Content-Length</span>
                                  <code>computed per request</code>
                                  <em>auto</em>
                                </div>
                              </div>
                            </>
                          )}
                        </div>
                      </>
                    )}

                    {tab === 'body' && (
                      <div className="body-tab">
                        <div className="seg">
                          {BODY_KINDS.map((k) => (
                            <button
                              key={k.id}
                              className={doc.bodyKind === k.id ? 'on' : ''}
                              onClick={() => setDoc({ ...doc, bodyKind: k.id, method: k.id !== 'none' && doc.method === 'GET' ? 'POST' : doc.method })}
                            >
                              {k.label}
                            </button>
                          ))}
                        </div>
                        {doc.bodyKind === 'none' && <p className="hint">No request body.</p>}
                        {(doc.bodyKind === 'json' || doc.bodyKind === 'xml' || doc.bodyKind === 'text') && (
                          <div className="editor-box grow">
                            <CodeEditor value={doc.body} lang={doc.bodyKind === 'json' ? 'json' : 'text'} height="100%" onChange={(body) => setDoc({ ...doc, body })} />
                          </div>
                        )}
                        {doc.bodyKind === 'form' && <KVTable rows={doc.form} onChange={(form) => setDoc({ ...doc, form })} keyPlaceholder="field" />}
                        {doc.bodyKind === 'graphql' && (
                          <GraphqlPanel
                            gql={doc.gql}
                            onChange={(gql) => setDoc({ ...doc, gql })}
                            schema={schemas[doc.id] ?? null}
                            schemaError={schemaErr}
                            loading={schemaLoading}
                            onFetchSchema={fetchSchema}
                          />
                        )}
                      </div>
                    )}

                    {tab === 'fuzz' && <FuzzPanel doc={doc} onChange={setDoc} total={total} sessions={sessions} />}
                  </div>
                </section>

                <section className="panel">
                  <div className="pills">
                    <button className={resTab === 'response' ? 'on' : ''} onClick={() => setResTab('response')}>
                      Response
                    </button>
                    <button className={resTab === 'fuzz' ? 'on' : ''} onClick={() => setResTab('fuzz')}>
                      Fuzz results {run && <span className={`n ${running ? 'hot live' : ''}`}>{results.length}</span>}
                    </button>
                  </div>
                  <div className="panel-body flush">
                    {resTab === 'response' &&
                      (single ? (
                        <ResponseView r={single} />
                      ) : (
                        <div className="empty">
                          <div className="empty-ico">
                            <Icon name="send" size={22} />
                          </div>
                          <p>
                            Press <kbd>Send</kbd> to fire the request once with default values
                            {activeSession ? ` as ${activeSession.name}` : ''}.
                          </p>
                        </div>
                      ))}
                    {resTab === 'fuzz' && <Results run={run} results={results} onStop={stopFuzz} />}
                  </div>
                </section>
              </div>
            </>
          )}
          {consoleOpen && (
            <ConsolePanel
              entries={con.entries}
              stats={con.stats}
              height={consoleH}
              onResize={setConsoleH}
              onClose={() => setConsoleOpen(false)}
              onClear={con.clear}
              onOpen={openEntry}
              onReplay={replay}
              toast={flash}
            />
          )}
        </main>

        {showSettings && <SettingsModal settings={allSettings} onChange={setSettings} onClose={() => setShowSettings(false)} />}
        {toast && (
          <div className="toast" onClick={() => setToast(null)}>
            {toast}
          </div>
        )}
      </div>
    </SessionsCtx.Provider>
  );
}
