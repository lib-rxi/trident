/**
 * Portable Trident files (`*.trident.json`): one request, one flow or one
 * collection, self-contained and readable, so people and AI tools can write
 * and edit them by hand. Schema: schema/trident.schema.json. Spec: docs/FILE_FORMAT.md.
 *
 * Inside a file things refer to each other by readable keys (a step's `id`, an
 * output's `name`), never by Trident's internal ids. Opening a file always mints
 * fresh internal ids, so the same file can be opened twice.
 *
 * Sessions are never written (they hold secrets). A request or flow names its
 * session by `session` (the session's name); opening it links the session of
 * that name if there is one.
 */
import { newItem, type Check, type CheckKind, type Collection, type CollectionItem } from './collections';
import { autoLayout, type Flow, type FlowEdge, type FlowNode, type OutputSource, type TargetKind } from './flows';
import type { Session } from './sessions';
import { kv, METHODS, newDoc, uid, type BodyKind, type Encoding, type KV, type MarkerCfg, type Method, type Mode, type ReqDoc } from './types';

export const FORMAT_VERSION = 1;
export const FILE_EXT = 'trident.json';
export const SCHEMA_URL = 'https://raw.githubusercontent.com/lib-rxi/trident/main/schema/trident.schema.json';

// ------------------------------------------------------------------ file types

/** Headers, params and form fields: an object, or a list when order, duplicates or disabled entries matter. */
export type PKVs = Record<string, string> | { key: string; value: string; enabled?: boolean }[];

export interface PRequest {
  name?: string;
  method?: Method;
  url: string;
  params?: PKVs;
  headers?: PKVs;
  body?: { kind: Exclude<BodyKind, 'none' | 'graphql' | 'form'>; text: string } | { kind: 'form'; fields: PKVs } | { kind: 'graphql'; query: string; variables?: unknown; operationName?: string };
  /** Fuzz markers: §name§ in the url, params, headers or body. */
  markers?: Record<string, { values?: string[] | string; default?: string; encoding?: Encoding }>;
  mode?: Mode;
  /** Browser-like automatic headers (User-Agent etc). */
  autoHeaders?: { enabled?: boolean; uaPreset?: string; customUa?: string; browserLike?: boolean };
  /** Name of the session to send as. */
  session?: string;
  /** Names of sessions to repeat every fuzz payload under. */
  fuzzSessions?: string[];
}

export interface POutput {
  name: string;
  from?: OutputSource;
  /** JSON path, header or cookie name, or regex (first group). Not used for `status`. */
  path?: string;
}

export interface PStep {
  /** Unique within the flow; wires refer to it. */
  id: string;
  request: PRequest;
  outputs?: POutput[];
  disabled?: boolean;
  /** Canvas position; laid out automatically when missing. */
  x?: number;
  y?: number;
}

export interface PWire {
  /** Step id. */
  from: string;
  /** Output name on that step. */
  output: string;
  /** Step id. */
  to: string;
  /** Where the value goes; default `{ kind: "var", name: <output> }`, i.e. fills {{output}}. */
  into?: { kind: TargetKind; name: string };
  prefix?: string;
  suffix?: string;
  encoding?: '' | 'url' | 'base64';
}

export interface PFlow {
  name?: string;
  session?: string;
  steps: PStep[];
  wires?: PWire[];
}

export interface PCheck {
  kind: CheckKind;
  path?: string;
  value?: string;
}

export type PItem = ({ request: PRequest } | { flow: PFlow }) & { enabled?: boolean; checks?: PCheck[] };

export interface PCollection {
  name?: string;
  vars?: Record<string, string> | { key: string; value: string; enabled?: boolean }[];
  /** Session names to run every item as. */
  sessions?: string[];
  stopOnFail?: boolean;
  items: PItem[];
}

export type TridentFile = { $schema?: string; trident: number } & (
  | { kind: 'request'; request: PRequest }
  | { kind: 'flow'; flow: PFlow }
  | { kind: 'collection'; collection: PCollection }
);

// ------------------------------------------------------------------ export

const kvsOut = (list: KV[]): PKVs | undefined => {
  const rows = list.filter((r) => r.key.trim() || r.value);
  if (!rows.length) return undefined;
  const keys = rows.map((r) => r.key);
  const simple = rows.every((r) => r.enabled) && new Set(keys).size === keys.length;
  return simple ? Object.fromEntries(rows.map((r) => [r.key, r.value])) : rows.map((r) => ({ key: r.key, value: r.value, ...(r.enabled ? {} : { enabled: false }) }));
};

const sessionName = (sessions: Session[], id: string | null | undefined) => (id ? sessions.find((s) => s.id === id)?.name : undefined);

export function requestOut(d: ReqDoc, sessions: Session[]): PRequest {
  const def = newDoc();
  const r: PRequest = { name: d.name, method: d.method, url: d.url };
  const params = kvsOut(d.params);
  const headers = kvsOut(d.headers);
  if (params) r.params = params;
  if (headers) r.headers = headers;
  if (d.bodyKind === 'graphql') {
    let variables: unknown = d.gql.variables;
    try {
      variables = JSON.parse(d.gql.variables || '{}');
    } catch {
      /* keep as text */
    }
    r.body = { kind: 'graphql', query: d.gql.query, ...(variables && JSON.stringify(variables) !== '{}' ? { variables } : {}), ...(d.gql.operationName ? { operationName: d.gql.operationName } : {}) };
  } else if (d.bodyKind === 'form') r.body = { kind: 'form', fields: kvsOut(d.form) ?? {} };
  else if (d.bodyKind !== 'none') r.body = { kind: d.bodyKind, text: d.body };
  // Only markers the request actually uses.
  const text = JSON.stringify([d.url, d.params, d.headers, d.body, d.form, d.gql]);
  const markers = Object.entries(d.markers).filter(([n]) => text.includes(`§${n}§`));
  if (markers.length)
    r.markers = Object.fromEntries(
      markers.map(([n, m]) => [n, { values: m.values.split('\n').filter((v) => v !== ''), default: m.default, ...(m.encoding !== 'auto' ? { encoding: m.encoding } : {}) }]),
    );
  if (d.mode !== 'sniper') r.mode = d.mode;
  if (JSON.stringify(d.auto) !== JSON.stringify(def.auto)) r.autoHeaders = d.auto;
  const s = sessionName(sessions, d.sessionId);
  if (s) r.session = s;
  const fs = d.fuzzSessions.map((id) => sessionName(sessions, id)).filter((x): x is string => !!x);
  if (fs.length) r.fuzzSessions = fs;
  return r;
}

/** Readable, unique step ids from request names: "Login" → "login", "login-2". */
function stepKeys(flow: Flow, docs: ReqDoc[]): Map<string, string> {
  const used = new Set<string>();
  const out = new Map<string, string>();
  for (const n of flow.nodes) {
    const name = docs.find((d) => d.id === n.docId)?.name ?? 'step';
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'step';
    let k = base;
    for (let i = 2; used.has(k); i++) k = `${base}-${i}`;
    used.add(k);
    out.set(n.id, k);
  }
  return out;
}

export function flowOut(flow: Flow, docs: ReqDoc[], sessions: Session[]): PFlow {
  const keys = stepKeys(flow, docs);
  const steps: PStep[] = flow.nodes.flatMap((n) => {
    const d = docs.find((x) => x.id === n.docId);
    if (!d) return [];
    const s: PStep = { id: keys.get(n.id)!, request: requestOut(d, sessions) };
    const outs = n.outputs.filter((o) => o.name.trim()).map((o) => ({ name: o.name.trim(), from: o.source, ...(o.source !== 'status' ? { path: o.path } : {}) }));
    if (outs.length) s.outputs = outs;
    if (n.disabled) s.disabled = true;
    s.x = n.x;
    s.y = n.y;
    return [s];
  });
  const wires: PWire[] = flow.edges.flatMap((e) => {
    const src = flow.nodes.find((n) => n.id === e.from);
    const out = src?.outputs.find((o) => o.id === e.outputId);
    if (!out?.name.trim() || !keys.has(e.from) || !keys.has(e.to)) return [];
    const w: PWire = { from: keys.get(e.from)!, output: out.name.trim(), to: keys.get(e.to)! };
    if (!(e.target.kind === 'var' && e.target.name === w.output)) w.into = e.target;
    if (e.transform.prefix) w.prefix = e.transform.prefix;
    if (e.transform.suffix) w.suffix = e.transform.suffix;
    if (e.transform.encoding) w.encoding = e.transform.encoding;
    return [w];
  });
  const f: PFlow = { name: flow.name, steps };
  const s = sessionName(sessions, flow.sessionId);
  if (s) f.session = s;
  if (wires.length) f.wires = wires;
  return f;
}

export function collectionOut(c: Collection, docs: ReqDoc[], flows: Flow[], sessions: Session[]): PCollection {
  const items: PItem[] = c.items.flatMap((it): PItem[] => {
    const extra = { ...(it.enabled ? {} : { enabled: false }), ...(it.checks.length ? { checks: it.checks.map((k) => ({ kind: k.kind, ...(k.path ? { path: k.path } : {}), value: k.value })) } : {}) };
    if (it.kind === 'request') {
      const d = docs.find((x) => x.id === it.refId);
      return d ? [{ request: requestOut(d, sessions), ...extra }] : [];
    }
    const f = flows.find((x) => x.id === it.refId);
    return f ? [{ flow: flowOut(f, docs, sessions), ...extra }] : [];
  });
  const out: PCollection = { name: c.name, items };
  const vars = kvsOut(c.vars);
  if (vars) out.vars = vars;
  const ss = c.sessionIds.map((id) => sessionName(sessions, id)).filter((x): x is string => !!x);
  if (ss.length) out.sessions = ss;
  if (c.stopOnFail) out.stopOnFail = true;
  return out;
}

const wrap = (body: object) => JSON.stringify({ $schema: SCHEMA_URL, trident: FORMAT_VERSION, ...body }, null, 2) + '\n';
export const exportRequest = (d: ReqDoc, sessions: Session[]) => wrap({ kind: 'request', request: requestOut(d, sessions) });
export const exportFlow = (f: Flow, docs: ReqDoc[], sessions: Session[]) => wrap({ kind: 'flow', flow: flowOut(f, docs, sessions) });
export const exportCollection = (c: Collection, docs: ReqDoc[], flows: Flow[], sessions: Session[]) => wrap({ kind: 'collection', collection: collectionOut(c, docs, flows, sessions) });

/** A file name for an export: "Login test" → "login-test.trident.json". */
export const fileNameFor = (name: string) => `${name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'untitled'}.${FILE_EXT}`;

// ------------------------------------------------------------------ import

/** What opening a file adds to the workspace. Ids are fresh; owners point inside the bundle. */
export interface Imported {
  kind: TridentFile['kind'];
  name: string;
  docs: ReqDoc[];
  flows: Flow[];
  /** Set when the file is a collection. */
  collection: Collection | null;
  /** Things that were dropped or guessed, for the user to see. */
  warnings: string[];
}

class FormatError extends Error {}
const fail = (msg: string): never => {
  throw new FormatError(msg);
};
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, fallback = '') => (typeof v === 'string' ? v : v == null ? fallback : String(v));

function kvsIn(v: unknown, where: string): KV[] {
  if (v == null) return [];
  if (Array.isArray(v))
    return v.map((r, i) => {
      if (!isObj(r)) fail(`${where}[${i}] must be an object with key and value`);
      const row = r as Record<string, unknown>;
      return { ...kv(str(row.key), str(row.value)), enabled: row.enabled !== false };
    });
  if (isObj(v)) return Object.entries(v).map(([k, val]) => kv(k, str(val)));
  return fail(`${where} must be an object or a list`);
}

const sessionId = (sessions: Session[], name: unknown, warnings: string[]) => {
  if (typeof name !== 'string' || !name) return null;
  const s = sessions.find((x) => x.name === name);
  if (!s) warnings.push(`No session named “${name}”; it was left unset.`);
  return s?.id ?? null;
};

function requestIn(v: unknown, where: string, owner: ReqDoc['owner'], sessions: Session[], warnings: string[]): ReqDoc {
  if (!isObj(v)) fail(`${where} must be an object`);
  const r = v as Record<string, unknown>;
  if (typeof r.url !== 'string') fail(`${where}.url is required`);
  const d = newDoc(str(r.name, 'Imported request'));
  d.owner = owner;
  d.markers = {};
  d.body = '';
  d.url = r.url as string;
  const method = str(r.method, 'GET').toUpperCase();
  if (!(METHODS as readonly string[]).includes(method)) fail(`${where}.method “${method}” is not one of ${METHODS.join(', ')}`);
  d.method = method as Method;
  d.params = kvsIn(r.params, `${where}.params`);
  d.headers = kvsIn(r.headers, `${where}.headers`);
  if (r.body != null) {
    if (!isObj(r.body)) fail(`${where}.body must be an object`);
    const b = r.body as Record<string, unknown>;
    const kind = str(b.kind);
    if (kind === 'graphql') {
      d.bodyKind = 'graphql';
      d.gql = { query: str(b.query), variables: typeof b.variables === 'string' ? b.variables : JSON.stringify(b.variables ?? {}, null, 2), operationName: str(b.operationName) };
    } else if (kind === 'form') {
      d.bodyKind = 'form';
      d.form = kvsIn(b.fields, `${where}.body.fields`);
    } else if (['json', 'xml', 'text'].includes(kind)) {
      d.bodyKind = kind as BodyKind;
      d.body = typeof b.text === 'string' ? b.text : JSON.stringify(b.text ?? b.json ?? '', null, 2);
    } else fail(`${where}.body.kind must be json, xml, text, form or graphql`);
  }
  if (r.markers != null) {
    if (!isObj(r.markers)) fail(`${where}.markers must be an object`);
    for (const [n, m] of Object.entries(r.markers as Record<string, unknown>)) {
      const mm = isObj(m) ? m : {};
      const values = Array.isArray(mm.values) ? mm.values.map((x) => str(x)).join('\n') : str(mm.values);
      d.markers[n] = { values, default: str(mm.default), encoding: (str(mm.encoding, 'auto') as Encoding) || 'auto' } satisfies MarkerCfg;
    }
  }
  if (typeof r.mode === 'string') d.mode = r.mode as Mode;
  if (isObj(r.autoHeaders)) d.auto = { ...d.auto, ...(r.autoHeaders as Partial<ReqDoc['auto']>) };
  d.sessionId = sessionId(sessions, r.session, warnings);
  d.fuzzSessions = Array.isArray(r.fuzzSessions) ? r.fuzzSessions.map((n) => sessionId(sessions, n, warnings)).filter((x): x is string => !!x) : [];
  return d;
}

const OUTPUT_FROM: OutputSource[] = ['json', 'header', 'cookie', 'regex', 'status'];
const TARGETS: TargetKind[] = ['var', 'header', 'query', 'gqlVar', 'jsonBody'];

function flowIn(v: unknown, where: string, sessions: Session[], warnings: string[]): { flow: Flow; docs: ReqDoc[] } {
  if (!isObj(v)) fail(`${where} must be an object`);
  const f = v as Record<string, unknown>;
  if (!Array.isArray(f.steps)) fail(`${where}.steps must be a list`);
  const flowId = uid();
  const docs: ReqDoc[] = [];
  const byKey = new Map<string, FlowNode>();
  let placed = true;
  const nodes: FlowNode[] = (f.steps as unknown[]).map((s, i) => {
    const w = `${where}.steps[${i}]`;
    if (!isObj(s)) fail(`${w} must be an object`);
    const st = s as Record<string, unknown>;
    const key = str(st.id) || `step-${i + 1}`;
    if (byKey.has(key)) fail(`${w}.id “${key}” is used twice`);
    const d = requestIn(st.request, `${w}.request`, { kind: 'flow', id: flowId }, sessions, warnings);
    docs.push(d);
    const outputs = (Array.isArray(st.outputs) ? st.outputs : []).map((o, j) => {
      if (!isObj(o) || typeof o.name !== 'string' || !o.name) fail(`${w}.outputs[${j}].name is required`);
      const oo = o as Record<string, unknown>;
      const source = str(oo.from, 'json') as OutputSource;
      if (!OUTPUT_FROM.includes(source)) fail(`${w}.outputs[${j}].from must be one of ${OUTPUT_FROM.join(', ')}`);
      return { id: uid(), name: oo.name as string, source, path: str(oo.path) };
    });
    if (typeof st.x !== 'number' || typeof st.y !== 'number') placed = false;
    const n: FlowNode = { id: uid(), docId: d.id, x: Number(st.x) || 0, y: Number(st.y) || 0, disabled: st.disabled === true, outputs };
    byKey.set(key, n);
    return n;
  });
  const edges: FlowEdge[] = (Array.isArray(f.wires) ? f.wires : []).flatMap((x, i) => {
    const w = `${where}.wires[${i}]`;
    if (!isObj(x)) fail(`${w} must be an object`);
    const e = x as Record<string, unknown>;
    const from = byKey.get(str(e.from));
    const to = byKey.get(str(e.to));
    if (!from) fail(`${w}.from “${str(e.from)}” is not a step id`);
    if (!to) fail(`${w}.to “${str(e.to)}” is not a step id`);
    const out = from!.outputs.find((o) => o.name === str(e.output));
    if (!out) fail(`${w}.output “${str(e.output)}” is not an output of step “${str(e.from)}”`);
    const into = isObj(e.into) ? e.into : { kind: 'var', name: out!.name };
    const kind = str(into.kind, 'var') as TargetKind;
    if (!TARGETS.includes(kind)) fail(`${w}.into.kind must be one of ${TARGETS.join(', ')}`);
    const enc = str(e.encoding) as FlowEdge['transform']['encoding'];
    return [{ id: uid(), from: from!.id, outputId: out!.id, to: to!.id, target: { kind, name: str(into.name, out!.name) }, transform: { prefix: str(e.prefix), suffix: str(e.suffix), encoding: ['url', 'base64'].includes(enc) ? enc : '' } }];
  });
  let flow: Flow = { id: flowId, name: str(f.name, 'Imported flow'), nodes, edges, collectionId: null, sessionId: sessionId(sessions, f.session, warnings) };
  if (!placed) flow = autoLayout(flow);
  return { flow, docs };
}

const CHECKS: CheckKind[] = ['status', 'statusClass', 'bodyContains', 'bodyNotContains', 'jsonEquals', 'jsonExists', 'maxTime'];

/** Parses and validates a Trident file. Throws an Error with a readable message on bad input. */
export function parseTridentFile(text: string, sessions: Session[]): Imported {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`Not valid JSON: ${(e as Error).message}`);
  }
  if (!isObj(raw)) throw new Error('Not a Trident file: expected a JSON object.');
  if (raw.trident == null) throw new Error('Not a Trident file: missing "trident" version.');
  if (Number(raw.trident) > FORMAT_VERSION) throw new Error(`This file is format version ${raw.trident}; this Trident reads up to ${FORMAT_VERSION}. Update Trident.`);
  const warnings: string[] = [];
  try {
    switch (raw.kind) {
      case 'request': {
        const d = requestIn(raw.request, 'request', { kind: 'draft' }, sessions, warnings);
        return { kind: 'request', name: d.name, docs: [d], flows: [], collection: null, warnings };
      }
      case 'flow': {
        const { flow, docs } = flowIn(raw.flow, 'flow', sessions, warnings);
        return { kind: 'flow', name: flow.name, docs, flows: [flow], collection: null, warnings };
      }
      case 'collection': {
        if (!isObj(raw.collection)) fail('collection must be an object');
        const c = raw.collection as Record<string, unknown>;
        if (!Array.isArray(c.items)) fail('collection.items must be a list');
        const coll: Collection = {
          id: uid(),
          name: str(c.name, 'Imported collection'),
          items: [],
          vars: kvsIn(c.vars, 'collection.vars'),
          sessionIds: Array.isArray(c.sessions) ? c.sessions.map((n) => sessionId(sessions, n, warnings)).filter((x): x is string => !!x) : [],
          stopOnFail: c.stopOnFail === true,
        };
        const docs: ReqDoc[] = [];
        const flows: Flow[] = [];
        (c.items as unknown[]).forEach((x, i) => {
          const w = `collection.items[${i}]`;
          if (!isObj(x)) fail(`${w} must be an object`);
          const it = x as Record<string, unknown>;
          let item: CollectionItem;
          if ('request' in it) {
            const d = requestIn(it.request, `${w}.request`, { kind: 'collection', id: coll.id }, sessions, warnings);
            docs.push(d);
            item = newItem('request', d.id);
          } else if ('flow' in it) {
            const r = flowIn(it.flow, `${w}.flow`, sessions, warnings);
            r.flow.collectionId = coll.id;
            flows.push(r.flow);
            docs.push(...r.docs);
            item = newItem('flow', r.flow.id);
          } else return fail(`${w} needs a "request" or a "flow"`);
          item.enabled = it.enabled !== false;
          item.checks = (Array.isArray(it.checks) ? (it.checks as unknown[]) : []).map((k, j): Check => {
            if (!isObj(k) || !CHECKS.includes(k.kind as CheckKind)) fail(`${w}.checks[${j}].kind must be one of ${CHECKS.join(', ')}`);
            const kk = k as Record<string, unknown>;
            return { id: uid(), kind: kk.kind as CheckKind, path: str(kk.path), value: str(kk.value) };
          });
          coll.items.push(item);
        });
        return { kind: 'collection', name: coll.name, docs, flows, collection: coll, warnings };
      }
      default:
        throw new Error('Not a Trident file: "kind" must be request, flow or collection.');
    }
  } catch (e) {
    if (e instanceof FormatError) throw new Error(`Invalid Trident file: ${e.message}`);
    throw e;
  }
}
