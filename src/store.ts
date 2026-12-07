import { useCallback, useEffect, useMemo, useState } from 'react';
import { DEFAULT_COLLECTION_ID, defaultCollection, newItem, type Collection } from './collections';
import type { Flow } from './flows';
import { newDoc, uid, type ReqDoc } from './types';

/**
 * Two layers:
 * - saved (localStorage): what Save wrote. Survives a quit.
 * - work (sessionStorage): drafts and unsaved edits of saved items. Survives a
 *   reload of the webview, not a quit — closing the app drops it (after asking).
 * What the UI sees is saved overlaid with work.
 */

export function usePersisted<T>(key: string, init: () => T, store: Storage = localStorage): [T, (v: T | ((p: T) => T)) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const raw = store.getItem(key);
      if (raw) return JSON.parse(raw) as T;
    } catch {
      /* storage unavailable */
    }
    return init();
  });
  useEffect(() => {
    try {
      store.setItem(key, JSON.stringify(v));
    } catch {
      /* storage unavailable */
    }
  }, [key, v, store]);
  return [v, setV];
}

export function graphqlStarter(): ReqDoc {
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

const body = (d: ReqDoc) => JSON.stringify({ ...d, id: '', owner: null });
/** A request still exactly as "New request" / "New GraphQL request" made it: nothing to lose by deleting it. */
export const isPristine = (d: ReqDoc) => body(d) === body(newDoc()) || body(d) === body(graphqlStarter());

/** Fills fields added in later versions into docs saved by older ones. */
const upgradeDoc = (d: ReqDoc): ReqDoc => ({ ...d, sessionId: d.sessionId ?? null, fuzzSessions: d.fuzzSessions ?? [], owner: d.owner ?? { kind: 'draft' } });

export const cloneDoc = (d: ReqDoc, owner: ReqDoc['owner'], name = d.name): ReqDoc => ({ ...structuredClone(d), id: uid(), name, owner });

// ------------------------------------------------------------------ migration

const K = { docs: 'trident.docs', flows: 'trident.flows', colls: 'trident.collections', ver: 'trident.schemaVersion' };
const SCHEMA = 2;

/**
 * v1 → v2: requests, flows and collections were all shared by reference.
 * Now each request has exactly one owner (a collection or a flow) and each
 * flow lives in exactly one collection. Shared things get copied.
 */
export function migrate() {
  try {
    if (Number(localStorage.getItem(K.ver)) >= SCHEMA) return;
    const read = <T,>(k: string): T[] => JSON.parse(localStorage.getItem(k) ?? '[]');
    const oldDocs = read<ReqDoc>(K.docs).map(upgradeDoc);
    const oldFlows = read<Flow>(K.flows);
    const oldColls = read<Collection>(K.colls);
    if (oldDocs.length || oldFlows.length || oldColls.length) {
      localStorage.setItem('trident.backup.v1', JSON.stringify({ docs: oldDocs, flows: oldFlows, collections: oldColls }));
    }
    const byId = new Map(oldDocs.map((d) => [d.id, d]));
    const docs: ReqDoc[] = [];
    const taken = new Set<string>();
    /** The original doc for its first owner, a copy for every later one. */
    const claim = (id: string, owner: ReqDoc['owner']): string | null => {
      const d = byId.get(id);
      if (!d) return null;
      if (!taken.has(id)) {
        taken.add(id);
        docs.push({ ...d, owner });
        return id;
      }
      const c = cloneDoc(d, owner);
      docs.push(c);
      return c.id;
    };

    const def = oldColls.find((c) => c.id === DEFAULT_COLLECTION_ID) ?? defaultCollection();
    const colls = [def, ...oldColls.filter((c) => c.id !== DEFAULT_COLLECTION_ID)].map((c) => ({ ...c, items: [...c.items] }));
    const flowHome = new Map<string, string>();
    for (const c of colls) {
      c.items = c.items.flatMap((it) => {
        if (it.kind === 'request') {
          const id = claim(it.refId, { kind: 'collection', id: c.id });
          return id ? [{ ...it, refId: id }] : [];
        }
        if (flowHome.has(it.refId)) return []; // a flow lives in one collection: the first one
        flowHome.set(it.refId, c.id);
        return [it];
      });
    }
    // Flow steps: a request no collection claimed becomes the first flow's own; everyone else gets a copy.
    const flows: Flow[] = oldFlows.map((f) => {
      const home = flowHome.get(f.id) ?? DEFAULT_COLLECTION_ID;
      if (!flowHome.has(f.id)) colls[0].items.push(newItem('flow', f.id));
      const nodes = f.nodes.flatMap((n) => {
        const d = byId.get(n.docId);
        if (!d) return [n];
        const id = claim(n.docId, { kind: 'flow', id: f.id }); // first user keeps it, later ones get a copy
        return [{ ...n, docId: id ?? n.docId }];
      });
      return { ...f, nodes, collectionId: home };
    });
    // Whatever's left was a loose request in the old Requests list: keep it in Default unless it's untouched.
    for (const d of oldDocs) {
      if (taken.has(d.id) || isPristine(d)) continue;
      taken.add(d.id);
      docs.push({ ...d, owner: { kind: 'collection', id: DEFAULT_COLLECTION_ID } });
      colls[0].items.push(newItem('request', d.id));
    }
    localStorage.setItem(K.docs, JSON.stringify(docs));
    localStorage.setItem(K.flows, JSON.stringify(flows));
    localStorage.setItem(K.colls, JSON.stringify(colls));
    localStorage.setItem(K.ver, String(SCHEMA));
    localStorage.removeItem('trident.active');
  } catch (e) {
    console.error('migration failed', e);
  }
}

// ------------------------------------------------------------------ workspace

type Work = { docs: Record<string, ReqDoc>; flows: Record<string, Flow> };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export type Unsaved = { kind: 'request' | 'flow'; id: string; name: string; draft: boolean };

export function useWorkspace() {
  const [savedDocs, setSavedDocs] = usePersisted<ReqDoc[]>(K.docs, () => []);
  const [savedFlows, setSavedFlows] = usePersisted<Flow[]>(K.flows, () => []);
  const [rawColls, setCollections] = usePersisted<Collection[]>(K.colls, () => [defaultCollection()]);
  const [work, setWork] = usePersisted<Work>('trident.work', () => ({ docs: {}, flows: {} }), sessionStorage);

  const collections = useMemo(
    () => (rawColls.some((c) => c.id === DEFAULT_COLLECTION_ID) ? rawColls : [defaultCollection(), ...rawColls]).sort((a, b) => Number(b.id === DEFAULT_COLLECTION_ID) - Number(a.id === DEFAULT_COLLECTION_ID)),
    [rawColls],
  );
  const savedDocIds = useMemo(() => new Set(savedDocs.map((d) => d.id)), [savedDocs]);
  const savedFlowIds = useMemo(() => new Set(savedFlows.map((f) => f.id)), [savedFlows]);

  const docs = useMemo(() => {
    const out = savedDocs.map((d) => upgradeDoc(work.docs[d.id] ?? d));
    for (const d of Object.values(work.docs)) if (!savedDocIds.has(d.id)) out.push(upgradeDoc(d));
    return out;
  }, [savedDocs, savedDocIds, work.docs]);
  const flows = useMemo(() => {
    const out: Flow[] = savedFlows.map((f) => ({ ...(work.flows[f.id] ?? f), collectionId: f.collectionId ?? DEFAULT_COLLECTION_ID }));
    for (const f of Object.values(work.flows)) if (!savedFlowIds.has(f.id)) out.push({ ...f, collectionId: null });
    return out;
  }, [savedFlows, savedFlowIds, work.flows]);

  // ---- edits (working layer)
  const setDoc = useCallback(
    (d: ReqDoc) =>
      setWork((w) => {
        const saved = savedDocs.find((x) => x.id === d.id);
        const docs = { ...w.docs };
        if (saved && same(saved, d)) delete docs[d.id];
        else docs[d.id] = d;
        return { ...w, docs };
      }),
    [savedDocs, setWork],
  );
  const addDocs = useCallback((ds: ReqDoc[]) => setWork((w) => ({ ...w, docs: { ...w.docs, ...Object.fromEntries(ds.map((d) => [d.id, d])) } })), [setWork]);
  const setFlow = useCallback(
    (f: Flow) =>
      setWork((w) => {
        const saved = savedFlows.find((x) => x.id === f.id);
        const flows = { ...w.flows };
        if (saved && same({ ...saved, collectionId: null }, { ...f, collectionId: null })) delete flows[f.id];
        else flows[f.id] = f;
        return { ...w, flows };
      }),
    [savedFlows, setWork],
  );

  // ---- state
  const isDraftDoc = (id: string) => !savedDocIds.has(id);
  const isDraftFlow = (id: string) => !savedFlowIds.has(id);
  const docDirty = (id: string) => id in work.docs;
  const flowDirty = (id: string) => id in work.flows || Object.values(work.docs).some((d) => d.owner?.kind === 'flow' && d.owner.id === id);

  const unsaved: Unsaved[] = useMemo(() => {
    const out: Unsaved[] = [];
    const flowsWithDirtySteps = new Set<string>();
    for (const d of Object.values(work.docs)) {
      if (d.owner?.kind === 'flow') flowsWithDirtySteps.add(d.owner.id);
      else if (savedDocIds.has(d.id) || !isPristine(d)) out.push({ kind: 'request', id: d.id, name: d.name, draft: !savedDocIds.has(d.id) }); // an untouched new request has nothing to lose
    }
    const fl = new Set([...Object.keys(work.flows), ...flowsWithDirtySteps]);
    for (const id of fl) {
      const f = work.flows[id] ?? savedFlows.find((x) => x.id === id);
      if (f && (savedFlowIds.has(id) || f.nodes.length)) out.push({ kind: 'flow', id, name: f.name, draft: !savedFlowIds.has(id) });
    }
    return out;
  }, [work, savedDocIds, savedFlowIds, savedFlows]);

  // ---- save / revert
  const addItemTo = (collId: string, kind: 'request' | 'flow', refId: string) =>
    setCollections((cs) => {
      const all = cs.some((c) => c.id === DEFAULT_COLLECTION_ID) ? cs : [defaultCollection(), ...cs];
      return all.map((c) => (c.id === collId && !c.items.some((i) => i.kind === kind && i.refId === refId) ? { ...c, items: [...c.items, newItem(kind, refId)] } : c));
    });

  const upsert = <T extends { id: string }>(list: T[], items: T[]) => [
    ...list.map((x) => items.find((y) => y.id === x.id) ?? x),
    ...items.filter((y) => !list.some((x) => x.id === y.id)),
  ];

  const saveFlow = (id: string, into: string = DEFAULT_COLLECTION_ID) => {
    const f = flows.find((x) => x.id === id);
    if (!f) return;
    const home = f.collectionId ?? into;
    const stepIds = new Set(f.nodes.map((n) => n.docId));
    const steps = Object.values(work.docs).filter((d) => d.owner?.kind === 'flow' && d.owner.id === id && stepIds.has(d.id));
    setSavedFlows((all) => upsert(all, [{ ...f, collectionId: home }]));
    // Drop step requests the flow no longer uses.
    setSavedDocs((all) => upsert(all, steps).filter((d) => !(d.owner?.kind === 'flow' && d.owner.id === id && !stepIds.has(d.id))));
    if (!f.collectionId) addItemTo(home, 'flow', id);
    setWork((w) => {
      const docs = Object.fromEntries(Object.entries(w.docs).filter(([, d]) => !(d.owner?.kind === 'flow' && d.owner.id === id)));
      const flows = { ...w.flows };
      delete flows[id];
      return { docs, flows };
    });
  };

  const saveDoc = (id: string, into: string = DEFAULT_COLLECTION_ID) => {
    const d = docs.find((x) => x.id === id);
    if (!d) return;
    if (d.owner.kind === 'flow') return saveFlow(d.owner.id);
    const owner = d.owner.kind === 'collection' ? d.owner : { kind: 'collection' as const, id: into };
    setSavedDocs((all) => upsert(all, [{ ...d, owner }]));
    if (d.owner.kind === 'draft') addItemTo(owner.id, 'request', id);
    setWork((w) => {
      const docs = { ...w.docs };
      delete docs[id];
      return { ...w, docs };
    });
  };

  const revertDoc = (id: string) =>
    setWork((w) => {
      const docs = { ...w.docs };
      delete docs[id];
      return { ...w, docs };
    });
  const revertFlow = (id: string) =>
    setWork((w) => {
      const docs = Object.fromEntries(Object.entries(w.docs).filter(([, d]) => !(d.owner?.kind === 'flow' && d.owner.id === id)));
      const flows = { ...w.flows };
      delete flows[id];
      return { docs, flows };
    });

  const saveAll = () => {
    for (const u of unsaved) (u.kind === 'flow' ? saveFlow : saveDoc)(u.id);
  };
  const discardAll = () => setWork({ docs: {}, flows: {} });

  // ---- delete (both layers, plus collection items)
  const dropItems = (pred: (kind: string, refId: string) => boolean) => setCollections((cs) => cs.map((c) => ({ ...c, items: c.items.filter((i) => !pred(i.kind, i.refId)) })));
  const deleteDoc = (id: string) => {
    setSavedDocs((all) => all.filter((d) => d.id !== id));
    revertDoc(id);
    dropItems((k, r) => k === 'request' && r === id);
  };
  const deleteFlow = (id: string) => {
    setSavedFlows((all) => all.filter((f) => f.id !== id));
    setSavedDocs((all) => all.filter((d) => !(d.owner?.kind === 'flow' && d.owner.id === id)));
    revertFlow(id);
    dropItems((k, r) => k === 'flow' && r === id);
  };
  const deleteCollection = (id: string) => {
    const c = collections.find((x) => x.id === id);
    if (!c) return;
    const flowIds = new Set(c.items.filter((i) => i.kind === 'flow').map((i) => i.refId));
    const owned = (d: ReqDoc) => (d.owner?.kind === 'collection' && d.owner.id === id) || (d.owner?.kind === 'flow' && flowIds.has(d.owner.id));
    setSavedDocs((all) => all.filter((d) => !owned(d)));
    setSavedFlows((all) => all.filter((f) => !flowIds.has(f.id)));
    setWork((w) => ({
      docs: Object.fromEntries(Object.entries(w.docs).filter(([, d]) => !owned(d))),
      flows: Object.fromEntries(Object.entries(w.flows).filter(([fid]) => !flowIds.has(fid))),
    }));
    if (id === DEFAULT_COLLECTION_ID) setCollections((cs) => cs.map((x) => (x.id === id ? { ...x, items: [] } : x)));
    else setCollections((cs) => cs.filter((x) => x.id !== id));
  };

  /** Moves a saved request or flow to another collection. */
  const moveTo = (kind: 'request' | 'flow', refId: string, collId: string) => {
    setCollections((cs) => {
      const item = cs.flatMap((c) => c.items).find((i) => i.kind === kind && i.refId === refId) ?? newItem(kind, refId);
      return cs.map((c) => {
        const items = c.items.filter((i) => !(i.kind === kind && i.refId === refId));
        return c.id === collId ? { ...c, items: [...items, item] } : { ...c, items };
      });
    });
    if (kind === 'request') {
      const fix = (d: ReqDoc): ReqDoc => (d.id === refId ? { ...d, owner: { kind: 'collection', id: collId } } : d);
      setSavedDocs((all) => all.map(fix));
      setWork((w) => (w.docs[refId] ? { ...w, docs: { ...w.docs, [refId]: fix(w.docs[refId]) } } : w));
    } else {
      setSavedFlows((all) => all.map((f) => (f.id === refId ? { ...f, collectionId: collId } : f)));
    }
  };

  /** Copies a request into a collection as a new saved request there. */
  const copyDocTo = (id: string, collId: string, name?: string) => {
    const d = docs.find((x) => x.id === id);
    if (!d) return null;
    const c = cloneDoc(d, { kind: 'collection', id: collId }, name ?? d.name);
    setSavedDocs((all) => [...all, c]);
    addItemTo(collId, 'request', c.id);
    return c;
  };

  /** Adds what a Trident file held: a request as a draft, a flow (and its steps) saved into `into`, a collection with everything in it. */
  const importBundle = (b: { docs: ReqDoc[]; flows: Flow[]; collection: Collection | null }, into: string = DEFAULT_COLLECTION_ID) => {
    if (b.collection) {
      const c = b.collection;
      setSavedDocs((all) => [...all, ...b.docs]);
      setSavedFlows((all) => [...all, ...b.flows]);
      setCollections((cs) => [...cs, c]);
      return;
    }
    const flowDocs = b.docs.filter((d) => d.owner.kind === 'flow');
    const loose = b.docs.filter((d) => d.owner.kind !== 'flow');
    if (b.flows.length) {
      setSavedFlows((all) => [...all, ...b.flows.map((f) => ({ ...f, collectionId: into }))]);
      setSavedDocs((all) => [...all, ...flowDocs]);
      for (const f of b.flows) addItemTo(into, 'flow', f.id);
    }
    if (loose.length) addDocs(loose.map((d) => ({ ...d, owner: { kind: 'draft' as const } })));
  };

  return {
    importBundle,
    docs,
    flows,
    collections,
    setCollections,
    setDoc,
    addDocs,
    setFlow,
    isDraftDoc,
    isDraftFlow,
    docDirty,
    flowDirty,
    unsaved,
    saveDoc,
    saveFlow,
    revertDoc,
    revertFlow,
    saveAll,
    discardAll,
    deleteDoc,
    deleteFlow,
    deleteCollection,
    moveTo,
    copyDocTo,
  };
}
