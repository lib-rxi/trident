import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import type { GraphQLSchema } from 'graphql';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import markUrl from './assets/mark.png';
import { CodeEditor } from './components/CodeEditor';
import { CollectionView } from './components/CollectionView';
import { ConsolePanel } from './components/ConsolePanel';
import { FlowView, primeFlowRun } from './components/FlowView';
import { FuzzPanel } from './components/FuzzPanel';
import { GraphqlPanel } from './components/GraphqlPanel';
import { ConfirmHost, askChoice, askConfirm } from './components/ConfirmDialog';
import { Icon } from './components/Icon';
import { KVTable } from './components/KVTable';
import { Results, ResponseView, type RunState } from './components/Results';
import { SettingsModal, type SettingsTab } from './components/SettingsModal';
import { SessionsCtx } from './ctx';
import { DEFAULT_COLLECTION_ID, newCollection, type Collection } from './collections';
import { getChildren, getEntry, useConsole, type ConsoleEntry, type ConsoleSource } from './console';
import HomeView from './components/HomeView';
import { newFlow, type Flow, type StepState } from './flows';
import { exportCollection, exportFlow, exportRequest, FILE_EXT, fileNameFor, parseTridentFile } from './portable';
import { introspectionBody, schemaFromResponse } from './graphql';
import { autoHeaders, UA_PRESETS } from './headers';
import { getActiveField } from './markable';
import { buildTemplate, emptyMarker, nextMarkerName, parseValues, totalRequests, usedMarkers } from './request';
import { NO_SESSION, anonymousVariant, sessionSummary, toVariant, type Session, type Variant } from './sessions';
import { cloneDoc, graphqlStarter, isPristine, migrate, usePersisted, useWorkspace } from './store';
import { DEFAULT_SETTINGS, METHODS, newDoc, uid, type BodyKind, type FuzzDone, type FuzzResult, type Method, type ReqDoc, type Settings } from './types';

// Old shared-reference data → one owner per request/flow. Runs before the first read.
migrate();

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
/** Where an "Edit request" came from, so the request page can link back. */
type Origin = { kind: 'flow' | 'collection'; id: string; nodeId?: string };
type View =
  | { kind: 'home' }
  | { kind: 'request'; from?: Origin }
  | { kind: 'flow'; id: string; focus?: { nodeId: string | null; nonce: number } }
  | { kind: 'collection'; id: string; focus?: { itemId: string; runId: string; nonce: number } };

export default function App() {
  const ws = useWorkspace();
  const { docs, flows, collections, setCollections } = ws;
  const [activeId, setActiveId] = usePersisted<string>('trident.active', () => '');
  const [sessions, setSessions] = usePersisted<Session[]>('trident.sessions', () => []);
  const [closedColls, setClosedColls] = usePersisted<string[]>('trident.closedCollections', () => []);
  const [collDrop, setCollDrop] = useState<string | null>(null);
  const [settings, setSettings] = usePersisted<Settings>('trident.settings', () => DEFAULT_SETTINGS);
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = usePersisted<boolean>('trident.sidebarCollapsed', () => false);
  const searchRef = useRef<HTMLInputElement>(null);
  const [view, setView] = useState<View>({ kind: 'home' });
  const [tab, setTab] = useState<ReqTab>('params');
  const [resTab, setResTab] = useState<'response' | 'fuzz'>('fuzz');
  const [showSettings, setShowSettings] = useState<boolean | SettingsTab>(false);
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

  // With nothing open, show a blank request; its first edit makes it a draft.
  const blank = useMemo(() => newDoc(), []);
  const doc = docs.find((d) => d.id === activeId) ?? docs.find((d) => d.owner.kind !== 'flow') ?? blank;
  const single = singles[doc.id] ?? null;
  const setDoc = ws.setDoc;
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
      if (mod && e.shiftKey && e.key.toLowerCase() === 'm' && view.kind === 'request') {
        e.preventDefault();
        markSelection();
      } else if (mod && e.key === 'Enter' && view.kind === 'request') {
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
      } else if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveCurrent();
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        openFile();
      } else if (mod && e.shiftKey && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        exportCurrent();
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
    ws.addDocs([d]);
    setActiveId(d.id);
    setView({ kind: 'request' });
  };
  const editingFlow = view.kind === 'flow' ? flows.find((f) => f.id === view.id) : undefined;
  const addFlow = () => {
    const f = newFlow(`Flow ${flows.length + 1}`);
    ws.setFlow(f);
    setView({ kind: 'flow', id: f.id });
  };
  const editingColl = view.kind === 'collection' ? collections.find((c) => c.id === view.id) : undefined;
  const makeCollection = () => {
    const c = newCollection(`Collection ${collections.length}`);
    setCollections((cs) => [...cs, c]);
    setClosedColls((x) => x.filter((id) => id !== c.id));
    return c;
  };
  const addCollection = () => setView({ kind: 'collection', id: makeCollection().id });
  const updateCollection = useCallback((c: Collection) => setCollections((all) => all.map((x) => (x.id === c.id ? c : x))), [setCollections]);
  const collName = (id: string) => collections.find((c) => c.id === id)?.name ?? 'Default';

  /** Saves a request (or the flow it's a step of) or a flow; drafts go into `into`. */
  const saveDoc = (id: string, into = DEFAULT_COLLECTION_ID) => {
    const d = docs.find((x) => x.id === id);
    if (!d) return;
    ws.saveDoc(id, into);
    flash(d.owner.kind === 'flow' ? 'Saved the flow' : `Saved to ${collName(d.owner.kind === 'collection' ? d.owner.id : into)}`);
  };
  const saveFlow = (id: string, into = DEFAULT_COLLECTION_ID) => {
    const f = flows.find((x) => x.id === id);
    if (!f) return;
    ws.saveFlow(id, into);
    flash(`Saved to ${collName(f.collectionId ?? into)}`);
  };
  // ---- Trident files (*.trident.json): export what's open, open any kind
  const exportCurrent = async () => {
    let text: string;
    let name: string;
    if (view.kind === 'flow' && editingFlow) [text, name] = [exportFlow(editingFlow, docs, sessions), editingFlow.name];
    else if (view.kind === 'collection' && editingColl) [text, name] = [exportCollection(editingColl, docs, flows, sessions), editingColl.name];
    else if (view.kind === 'request') [text, name] = [exportRequest(doc, sessions), doc.name];
    else return flash('Open a request, flow or collection to export it.');
    try {
      const path = await saveDialog({ title: 'Export to Trident file', defaultPath: fileNameFor(name), filters: [{ name: 'Trident file', extensions: ['json'] }] });
      if (!path) return;
      await invoke('write_text_file', { path, contents: text });
      flash(`Exported to ${path.split(/[\\/]/).pop()}`);
    } catch (e) {
      flash(`Export failed: ${e}`);
    }
  };
  const openPaths = async (paths: string[]) => {
    for (const path of paths) {
      const file = path.split(/[\\/]/).pop();
      try {
        const b = parseTridentFile(await invoke<string>('read_text_file', { path }), sessions);
        const into = view.kind === 'collection' && editingColl ? editingColl.id : DEFAULT_COLLECTION_ID;
        ws.importBundle(b, into);
        if (b.kind === 'collection' && b.collection) {
          setClosedColls((x) => x.filter((id) => id !== b.collection!.id));
          setView({ kind: 'collection', id: b.collection.id });
        } else if (b.kind === 'flow') setView({ kind: 'flow', id: b.flows[0].id });
        else (setActiveId(b.docs[0].id), setView({ kind: 'request' }));
        const into_ = b.kind === 'collection' ? '' : b.kind === 'flow' ? ` into ${collName(into)}` : ' as a draft';
        flash(`Opened ${b.kind} “${b.name}”${into_}${b.warnings.length ? `. ${[...new Set(b.warnings)].join(' ')}` : ''}`);
      } catch (e) {
        flash(`${file}: ${e instanceof Error ? e.message : e}`);
      }
    }
  };
  const openFile = async () => {
    try {
      const picked = await openDialog({ title: 'Open Trident file', multiple: true, filters: [{ name: 'Trident file', extensions: ['json'] }] });
      if (picked) await openPaths(Array.isArray(picked) ? picked : [picked]);
    } catch (e) {
      flash(`Open failed: ${e}`);
    }
  };
  // Files opened from the OS (double-click, Open With, command line).
  const openPathsRef = useRef(openPaths);
  openPathsRef.current = openPaths;
  useEffect(() => {
    const drain = () => invoke<string[]>('take_opened_files').then((p) => void (p.length && openPathsRef.current(p))).catch(() => {});
    drain();
    const un = listen('open-files', drain);
    return () => void un.then((f) => f()).catch(() => {});
  }, []);

  const saveCurrent = () => {
    if (view.kind === 'flow' && editingFlow) saveFlow(editingFlow.id);
    else if (view.kind === 'request') saveDoc(doc.id);
  };
  /** Drop a draft or saved request/flow onto a collection in the sidebar: saves a draft there, moves a saved one. */
  const dropOnCollection = (e: React.DragEvent, c: Collection) => {
    setCollDrop(null);
    const d = e.dataTransfer.getData('application/trident-doc');
    const fl = e.dataTransfer.getData('application/trident-flow');
    if (!d && !fl) return;
    e.preventDefault();
    if (d) {
      const x = docs.find((y) => y.id === d);
      if (!x || x.owner.kind === 'flow') return;
      if (x.owner.kind === 'draft') ws.saveDoc(d, c.id);
      else ws.moveTo('request', d, c.id);
    } else if (ws.isDraftFlow(fl)) ws.saveFlow(fl, c.id);
    else ws.moveTo('flow', fl, c.id);
    flash(`Moved to ${c.name}`);
  };
  /** From a flow: save the flow into a collection, or copy a step's request out as its own saved request. */
  const addToCollection = (collId: string | 'new', kind: 'request' | 'flow', refId: string) => {
    const target = collId === 'new' ? makeCollection().id : collId;
    const name = collId === 'new' ? `Collection ${collections.length}` : collName(target);
    if (kind === 'flow') {
      if (ws.isDraftFlow(refId)) ws.saveFlow(refId, target);
      else ws.moveTo('flow', refId, target);
      return flash(`Saved to ${name}`);
    }
    const c = ws.copyDocTo(refId, target);
    if (c) flash(`Saved "${c.name}" to ${name}`);
  };
  const deleteDoc = async (d: ReqDoc) => {
    if (!ws.isDraftDoc(d.id) && !isPristine(d) && !(await askConfirm(`Delete "${d.name}"?`))) return;
    ws.deleteDoc(d.id);
  };
  const deleteFlow = async (f: Flow) => {
    if (!ws.isDraftFlow(f.id) && f.nodes.length && !(await askConfirm(`Delete flow "${f.name}" and its ${f.nodes.length} step${f.nodes.length === 1 ? '' : 's'}?`))) return;
    ws.deleteFlow(f.id);
    if (view.kind === 'flow' && view.id === f.id) setView({ kind: 'home' });
  };
  const deleteCollection = async (c: Collection) => {
    const def = c.id === DEFAULT_COLLECTION_ID;
    if (c.items.length) {
      const n = (k: string, w: string) => {
        const x = c.items.filter((i) => i.kind === k).length;
        return x ? `${x} ${w}${x === 1 ? '' : 's'}` : '';
      };
      const what = [n('request', 'request'), n('flow', 'flow')].filter(Boolean).join(' and ');
      if (!(await askConfirm(def ? `Empty "${c.name}"? Its ${what} will be deleted.` : `Delete collection "${c.name}" and its ${what}?`))) return;
    } else if (def) return;
    ws.deleteCollection(c.id);
    if (view.kind === 'collection' && view.id === c.id && !def) setView({ kind: 'home' });
  };

  // Closing the window or ⌘Q: the app asks here first (src-tauri lib.rs).
  const unsavedRef = useRef(ws.unsaved);
  unsavedRef.current = ws.unsaved;
  const wsRef = useRef(ws);
  wsRef.current = ws;
  useEffect(() => {
    const un = listen('close-requested', async () => {
      const u = unsavedRef.current;
      if (u.length) {
        const names = u.slice(0, 6).map((x) => `• ${x.name || 'Untitled'}${x.draft ? '' : ' (edited)'}`).join('\n') + (u.length > 6 ? `\n• …and ${u.length - 6} more` : '');
        const pick = await askChoice(`You have ${u.length} unsaved ${u.length === 1 ? 'change' : 'changes'}:\n${names}\n\nNew drafts are saved to Default.`, [
          { id: 'cancel', label: 'Cancel' },
          { id: 'discard', label: 'Discard', kind: 'danger' },
          { id: 'save', label: 'Save all', kind: 'primary' },
        ]);
        if (!pick) return;
        if (pick === 'save') wsRef.current.saveAll();
        else wsRef.current.discardAll();
        await new Promise((r) => setTimeout(r, 50)); // let storage writes land
      }
      try {
        sessionStorage.removeItem('trident.work');
      } catch {
        /* ignore */
      }
      invoke('quit_app');
    });
    return () => void un.then((f) => f()).catch(() => {});
  }, []);
  /** The console's Open button: show an entry where it came from. */
  const openEntry = async (e: ConsoleEntry) => {
    const src = e.source;
    const full = e.light ? (await getEntry(e.id)) ?? e : e;
    const nonce = Date.now();
    if (src.kind === 'request' || src.kind === 'schema' || src.kind === 'fuzz') {
      let id = src.docId;
      if (!docs.some((d) => d.id === id)) {
        if (src.kind !== 'request' || !src.snapshot) return flash('That request was deleted.');
        const restored = cloneDoc(src.snapshot, { kind: 'draft' });
        ws.addDocs([restored]);
        flash('Restored the deleted request from the console as an unsaved draft.');
        id = restored.id;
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

  const origin = view.kind === 'request' ? view.from : undefined;
  const originName = origin ? (origin.kind === 'flow' ? flows.find((f) => f.id === origin.id)?.name : collections.find((c) => c.id === origin.id)?.name) : undefined;
  const goBack = () => {
    if (!origin) return;
    if (origin.kind === 'flow') setView({ kind: 'flow', id: origin.id, focus: { nodeId: origin.nodeId ?? null, nonce: Date.now() } });
    else setView({ kind: 'collection', id: origin.id });
  };

  const updateFlow = ws.setFlow;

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
            {(() => {
              const q = query.toLowerCase();
              const docHit = (d: ReqDoc) => !q || d.name.toLowerCase().includes(q) || d.url.toLowerCase().includes(q);
              const flowHit = (f: Flow) => !q || f.name.toLowerCase().includes(q);
              const verb = (d: ReqDoc) => (d.bodyKind === 'graphql' ? 'GQL' : d.method);
              const openDoc = (d: ReqDoc) => (setActiveId(d.id), setView({ kind: 'request' }));
              const docRow = (d: ReqDoc, child: boolean) => (
                <li
                  key={d.id}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData('application/trident-doc', d.id);
                    e.dataTransfer.effectAllowed = 'copyMove';
                  }}
                  title="Drag onto a flow canvas or another collection"
                  className={`${child ? 'tree-child' : ''} ${d.id === doc.id && view.kind === 'request' ? 'on' : ''}`}
                  onClick={() => openDoc(d)}
                >
                  <Icon name={d.bodyKind === 'graphql' ? 'graphql' : 'rest'} size={14} className={`req-kind ${d.bodyKind === 'graphql' ? 'k-gql' : 'k-rest'}`} />
                  <span className={`verb v-${verb(d)}`}>{verb(d)}</span>
                  <span className="tree-name">{d.name || 'Untitled'}</span>
                  {child && ws.docDirty(d.id) && <span className="dirty-dot" title="Unsaved changes" />}
                  <span className="li-actions">
                    {(!child || ws.docDirty(d.id)) && (
                      <button className="icon-btn" title={child ? 'Save (⌘S)' : 'Save to Default'} onClick={(e) => (e.stopPropagation(), saveDoc(d.id))}>
                        <Icon name="save" size={13} />
                      </button>
                    )}
                    {child && (
                      <button
                        className="icon-btn"
                        title="Duplicate"
                        onClick={(e) => (e.stopPropagation(), d.owner.kind === 'collection' && ws.copyDocTo(d.id, d.owner.id, d.name + ' copy'))}
                      >
                        <Icon name="copy" size={13} />
                      </button>
                    )}
                    <button className="icon-btn" title={child ? 'Delete' : 'Discard'} onClick={(e) => (e.stopPropagation(), deleteDoc(d))}>
                      <Icon name={child ? 'trash' : 'close'} size={13} />
                    </button>
                  </span>
                </li>
              );
              const flowRow = (f: Flow, child: boolean) => (
                <li
                  key={f.id}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData('application/trident-flow', f.id);
                    e.dataTransfer.effectAllowed = 'copyMove';
                  }}
                  className={`${child ? 'tree-child' : ''} ${view.kind === 'flow' && view.id === f.id ? 'on' : ''}`}
                  onClick={() => setView({ kind: 'flow', id: f.id })}
                >
                  <Icon name="flow" size={14} className="req-kind k-flow" />
                  <span className="verb v-FLOW">FLOW</span>
                  <span className="tree-name">{f.name || 'Untitled'}</span>
                  {child && ws.flowDirty(f.id) && <span className="dirty-dot" title="Unsaved changes" />}
                  <span className="li-actions">
                    {(!child || ws.flowDirty(f.id)) && (
                      <button className="icon-btn" title={child ? 'Save flow and its steps (⌘S)' : 'Save to Default'} onClick={(e) => (e.stopPropagation(), saveFlow(f.id))}>
                        <Icon name="save" size={13} />
                      </button>
                    )}
                    <button className="icon-btn" title={child ? 'Delete flow' : 'Discard'} onClick={(e) => (e.stopPropagation(), deleteFlow(f))}>
                      <Icon name={child ? 'trash' : 'close'} size={13} />
                    </button>
                  </span>
                </li>
              );
              const draftDocs = docs.filter((d) => d.owner.kind === 'draft' && docHit(d));
              const draftFlows = flows.filter((f) => f.collectionId === null && flowHit(f));
              return (
                <>
                  {draftDocs.length + draftFlows.length > 0 && (
                    <div className="section">
                      <div className="section-head plain">
                        <span className="nav-main static">
                          <Icon name="requests" size={18} /> <span className="label">Unsaved</span>
                          <span className="nav-count">{draftDocs.length + draftFlows.length}</span>
                        </span>
                      </div>
                      <ul className="tree">
                        {draftDocs.map((d) => docRow(d, false))}
                        {draftFlows.map((f) => flowRow(f, false))}
                      </ul>
                    </div>
                  )}
                  <div className="section">
                    <div className="section-head plain">
                      <span className="nav-main static">
                        <Icon name="collection" size={18} /> <span className="label">Collections</span>
                      </span>
                      <span className="row-actions">
                        <button className="icon-btn" title="New REST request" onClick={() => addDoc(newDoc())}>
                          <Icon name="plus" size={15} />
                        </button>
                        <button className="icon-btn" title="New GraphQL request" onClick={() => addDoc({ ...graphqlStarter(), name: 'New GraphQL request' })}>
                          <span className="gql-mini">GQL</span>
                        </button>
                        <button className="icon-btn" title="New flow" onClick={addFlow}>
                          <Icon name="flow" size={15} />
                        </button>
                        <button className="icon-btn" title="New collection" onClick={addCollection}>
                          <Icon name="collection" size={15} />
                        </button>
                        <button className="icon-btn" title={`Open a request, flow or collection (.${FILE_EXT}) (⌘O)`} onClick={openFile}>
                          <Icon name="folder" size={15} />
                        </button>
                      </span>
                    </div>
                    <ul className="tree">
                      {collections.map((c) => {
                        const kids = c.items.flatMap((it) => {
                          if (it.kind === 'request') {
                            const d = docs.find((x) => x.id === it.refId);
                            return d && docHit(d) ? [docRow(d, true)] : [];
                          }
                          const f = flows.find((x) => x.id === it.refId);
                          return f && flowHit(f) ? [flowRow(f, true)] : [];
                        });
                        if (q && !kids.length && !c.name.toLowerCase().includes(q)) return null;
                        const open = !!q || !closedColls.includes(c.id);
                        const dirty = c.items.some((i) => (i.kind === 'request' ? ws.docDirty(i.refId) : ws.flowDirty(i.refId)));
                        return [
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
                            title="Open the runner. Drop requests or flows here to move them in."
                          >
                            <button
                              className="tree-chev"
                              title={open ? 'Collapse' : 'Expand'}
                              onClick={(e) => {
                                e.stopPropagation();
                                setClosedColls((x) => (open ? [...x, c.id] : x.filter((id) => id !== c.id)));
                              }}
                            >
                              <Icon name={open ? 'chevdown' : 'chevron'} size={13} />
                            </button>
                            <Icon name="collection" size={14} />
                            <span className="tree-name">{c.name}</span>
                            {dirty && !open && <span className="dirty-dot" title="Has unsaved changes" />}
                            <span className="tree-meta">{c.items.length}</span>
                            {(c.id !== DEFAULT_COLLECTION_ID || c.items.length > 0) && (
                              <span className="li-actions">
                                <button className="icon-btn" title={c.id === DEFAULT_COLLECTION_ID ? 'Empty Default' : 'Delete collection'} onClick={(e) => (e.stopPropagation(), deleteCollection(c))}>
                                  <Icon name="trash" size={13} />
                                </button>
                              </span>
                            )}
                          </li>,
                          ...(open ? kids : []),
                          open && !kids.length && !q ? (
                            <li key={c.id + '-empty'} className="tree-child tree-empty">
                              Save or drop requests and flows here
                            </li>
                          ) : null,
                        ];
                      })}
                    </ul>
                  </div>
                </>
              );
            })()}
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
              <button className={`crumb-link crumb-home ${view.kind === 'home' ? 'on' : ''}`} title="Home" onClick={() => setView({ kind: 'home' })}>
                <Icon name="home" size={16} />
              </button>
              {view.kind !== 'home' && <Icon name="chevron" size={13} />}
              {view.kind === 'home' ? (
                <span className="crumb-on">Home</span>
              ) : view.kind === 'collection' && editingColl ? (
                <>
                  <span>Collections</span>
                  <Icon name="chevron" size={13} />
                  <input className="crumb-input" value={editingColl.name} spellCheck={false} onChange={(e) => updateCollection({ ...editingColl, name: e.target.value })} />
                </>
              ) : view.kind === 'flow' && editingFlow ? (
                <>
                  <span>{editingFlow.collectionId ? collName(editingFlow.collectionId) : 'Unsaved'}</span>
                  <Icon name="chevron" size={13} />
                  <input className="crumb-input" value={editingFlow.name} spellCheck={false} onChange={(e) => updateFlow({ ...editingFlow, name: e.target.value })} />
                </>
              ) : (
                <>
                  {originName ? (
                    <>
                      <button className="crumb-link" onClick={goBack} title="Back">
                        {origin!.kind === 'flow' ? 'Flows' : 'Collections'}
                      </button>
                      <Icon name="chevron" size={13} />
                      <button className="crumb-link" onClick={goBack} title="Back">
                        {originName}
                      </button>
                    </>
                  ) : (
                    <span>{doc.owner.kind === 'collection' ? collName(doc.owner.id) : 'Unsaved'}</span>
                  )}
                  <Icon name="chevron" size={13} />
                  <span className="crumb-on">
                    <span className={`verb v-${doc.bodyKind === 'graphql' ? 'GQL' : doc.method}`}>{doc.bodyKind === 'graphql' ? 'GQL' : doc.method}</span> {doc.name || 'Untitled'}
                  </span>
                </>
              )}
            </div>
            <span className="grow" />
            {(() => {
              if (view.kind === 'collection' || view.kind === 'home') return null;
              // Which flow (if any) this save belongs to: the open flow, or the flow owning the open step request.
              const flowId = view.kind === 'flow' ? editingFlow?.id : doc.owner.kind === 'flow' ? doc.owner.id : undefined;
              if (view.kind === 'flow' && !flowId) return null;
              const isFlowSave = !!flowId;
              const draft = flowId ? ws.isDraftFlow(flowId) : doc.owner.kind === 'draft';
              const dirty = flowId ? draft || ws.flowDirty(flowId) : draft || ws.docDirty(doc.id);
              const revert = () => (flowId ? ws.revertFlow(flowId) : ws.revertDoc(doc.id));
              return (
                <>
                  {dirty && !draft && (
                    <button className="top-icon" title="Discard unsaved changes" onClick={revert}>
                      <Icon name="undo" size={17} />
                    </button>
                  )}
                  <button
                    className={`top-icon save-btn ${dirty ? 'dirty' : ''}`}
                    disabled={!dirty}
                    title={!dirty ? 'Saved' : draft ? `Save ${isFlowSave ? 'flow ' : ''}to Default (⌘S)` : isFlowSave ? 'Save flow and its steps (⌘S)' : 'Save (⌘S)'}
                    onClick={saveCurrent}
                  >
                    <Icon name="save" size={18} />
                  </button>
                </>
              );
            })()}
            {(view.kind === 'request' || (view.kind === 'flow' && editingFlow) || (view.kind === 'collection' && editingColl)) && (
              <button className="top-icon" title={`Export this ${view.kind} to a .${FILE_EXT} file (⇧⌘E)`} onClick={exportCurrent}>
                <Icon name="share" size={17} />
              </button>
            )}
            <button className={`top-icon cn-toggle ${consoleOpen ? 'on' : ''}`} title="Console (⌘J)" onClick={() => setConsoleOpen(!consoleOpen)}>
              <Icon name="terminal" size={18} />
              {unseenErrors > 0 && <span className="n">{unseenErrors > 99 ? '99+' : unseenErrors}</span>}
            </button>
            <button className="top-icon" title="Settings (⌘,)" onClick={() => setShowSettings(true)}>
              <Icon name="settings" size={18} />
            </button>
          </div>
          {view.kind === 'home' ? (
            <HomeView newRest={() => addDoc(newDoc())} newGraphql={() => addDoc({ ...graphqlStarter(), name: 'New GraphQL request' })} newFlow={addFlow} />
          ) : view.kind === 'collection' && editingColl ? (
            <CollectionView
              collection={editingColl}
              onChange={updateCollection}
              docs={docs}
              flows={flows}
              sessions={sessions}
              settings={allSettings}
              openDoc={(id) => (setActiveId(id), setView({ kind: 'request', from: { kind: 'collection', id: editingColl.id } }))}
              openFlow={(id) => setView({ kind: 'flow', id })}
              consoleFocus={view.focus}
              toast={flash}
              bringIn={(kind, refId) => {
                const c = editingColl;
                if (kind === 'request') {
                  const d = docs.find((x) => x.id === refId);
                  if (!d) return null;
                  if (d.owner.kind === 'collection' && d.owner.id === c.id) return refId; // run it again
                  if (d.owner.kind === 'draft') {
                    ws.saveDoc(refId, c.id);
                    return null; // saving adds the row
                  }
                  ws.copyDocTo(refId, c.id);
                  return null; // the copy adds its own row
                }
                const f = flows.find((x) => x.id === refId);
                if (!f) return null;
                if (f.collectionId === c.id) return refId;
                if (f.collectionId === null) ws.saveFlow(refId, c.id);
                else ws.moveTo('flow', refId, c.id);
                return null;
              }}
              removeItem={async (it) => {
                const c = editingColl;
                const twin = c.items.some((x) => x.id !== it.id && x.kind === it.kind && x.refId === it.refId);
                if (twin) {
                  updateCollection({ ...c, items: c.items.filter((x) => x.id !== it.id) });
                  return true;
                }
                const d = it.kind === 'request' ? docs.find((x) => x.id === it.refId) : undefined;
                const f = it.kind === 'flow' ? flows.find((x) => x.id === it.refId) : undefined;
                if (!d && !f) {
                  updateCollection({ ...c, items: c.items.filter((x) => x.id !== it.id) });
                  return true;
                }
                const name = d?.name ?? f!.name;
                if (!(await askConfirm(`Delete ${d ? 'request' : 'flow'} "${name}"? It only lives in this collection.`))) return false;
                if (d) ws.deleteDoc(d.id);
                else ws.deleteFlow(f!.id);
                return true;
              }}
            />
          ) : view.kind === 'flow' && editingFlow ? (
            <FlowView
              flow={editingFlow}
              onChange={updateFlow}
              docs={docs}
              sessions={sessions}
              settings={allSettings}
              addDocs={ws.addDocs}
              updateDoc={setDoc}
              openDoc={(id, nodeId) => (setActiveId(id), setView({ kind: 'request', from: { kind: 'flow', id: editingFlow.id, nodeId } }))}
              toast={flash}
              focus={view.focus}
              collections={collections}
              addToCollection={addToCollection}
            />
          ) : (
            <>
              {originName && (
                <div className="origin-bar">
                  <button className="small" onClick={goBack}>
                    <Icon name="back" size={13} /> Back to {origin!.kind === 'flow' ? 'flow' : 'collection'} <strong>{originName}</strong>
                  </button>
                  <span className="hint">
                    {origin!.kind === 'flow'
                      ? 'This step’s own copy of the request. Saving saves the whole flow.'
                      : 'A request in this collection. Save (⌘S) keeps your changes.'}
                  </span>
                  {origin!.kind === 'flow' && (
                    <button className="small" title="Copy this step’s request into the flow’s collection as a request of its own" onClick={() => addToCollection(flows.find((f) => f.id === origin!.id)?.collectionId ?? DEFAULT_COLLECTION_ID, 'request', doc.id)}>
                      <Icon name="copy" size={13} /> Save as request
                    </button>
                  )}
                </div>
              )}
              <header className="page-head">
                <div className="title-row">
                  <input className="page-title" value={doc.name} spellCheck={false} onChange={(e) => setDoc({ ...doc, name: e.target.value })} />
                  <div className="session-select" style={{ ['--c' as string]: activeSession?.color ?? '#6b6f76' }}>
                    <span className="sdot" style={{ background: 'var(--c)' }} />
                    <select value={doc.sessionId ?? ''} onChange={(e) => (e.target.value === '__manage' ? setShowSettings('sessions') : setDoc({ ...doc, sessionId: e.target.value || null }))}>
                      <option value="">No session</option>
                      {sessions.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                      <option value="__manage">Manage sessions…</option>
                    </select>
                  </div>
                  <select
                    className="add-coll"
                    value=""
                    title={doc.owner.kind === 'draft' ? 'Save this request into a collection' : 'Save a copy into a collection'}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (!v) return;
                      if (doc.owner.kind === 'draft') saveDoc(doc.id, v === 'new' ? makeCollection().id : v);
                      else addToCollection(v, 'request', doc.id);
                    }}
                  >
                    <option value="">{doc.owner.kind === 'draft' ? 'Save to…' : 'Copy to…'}</option>
                    {collections.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                        {doc.owner.kind === 'collection' && doc.owner.id === c.id ? ' (here)' : ''}
                      </option>
                    ))}
                    <option value="new">New collection…</option>
                  </select>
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

        <ConfirmHost />
        {showSettings && (
          <SettingsModal
            settings={allSettings}
            onChange={setSettings}
            onClose={() => setShowSettings(false)}
            sessions={sessions}
            setSessions={setSessions}
            initialTab={showSettings === true ? 'general' : showSettings}
          />
        )}
        {toast && (
          <div className="toast" onClick={() => setToast(null)}>
            {toast}
          </div>
        )}
      </div>
    </SessionsCtx.Provider>
  );
}
