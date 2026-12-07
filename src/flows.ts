import { buildTemplate, emptyMarker, usedMarkers } from './request';
import { toVariant, type Session } from './sessions';
import { kv, newDoc, uid, type FuzzResult, type KV, type ReqDoc } from './types';

export type OutputSource = 'json' | 'header' | 'cookie' | 'regex' | 'status';
export type TargetKind = 'var' | 'header' | 'query' | 'gqlVar' | 'jsonBody';

export interface OutputDef {
  id: string;
  name: string;
  source: OutputSource;
  path: string;
}

export interface FlowNode {
  id: string;
  docId: string;
  x: number;
  y: number;
  disabled: boolean;
  outputs: OutputDef[];
}

export interface FlowEdge {
  id: string;
  from: string;
  /** OutputDef id on the source node ('' until one is chosen). */
  outputId: string;
  to: string;
  target: { kind: TargetKind; name: string };
  transform: { prefix: string; suffix: string; encoding: '' | 'url' | 'base64' };
}

export interface Flow {
  id: string;
  name: string;
  nodes: FlowNode[];
  edges: FlowEdge[];
  /** The collection that keeps it; null while it's an unsaved draft. */
  collectionId: string | null;
  /** Session every step is sent as. */
  sessionId?: string | null;
}

export interface StepState {
  state: 'running' | 'done' | 'failed' | 'skipped';
  result: FuzzResult | null;
  outputs: Record<string, unknown>;
  inputs: Record<string, string>;
  error: string | null;
}

export const newFlow = (name = 'New flow'): Flow => ({ id: uid(), name, nodes: [], edges: [], collectionId: null });

export const OUTPUT_SOURCES: { id: OutputSource; label: string; placeholder: string }[] = [
  { id: 'json', label: 'JSON path', placeholder: 'data.token' },
  { id: 'header', label: 'Header', placeholder: 'x-auth-token' },
  { id: 'cookie', label: 'Cookie', placeholder: 'session' },
  { id: 'regex', label: 'Regex', placeholder: 'csrf" value="([^"]+)' },
  { id: 'status', label: 'Status code', placeholder: '' },
];

export const TARGET_KINDS: { id: TargetKind; label: string; short: string }[] = [
  { id: 'var', label: '{{variable}}', short: 'var' },
  { id: 'header', label: 'Header', short: 'H' },
  { id: 'query', label: 'Query param', short: '?' },
  { id: 'gqlVar', label: 'GraphQL variable', short: '$' },
  { id: 'jsonBody', label: 'JSON body path', short: 'body' },
];

export function edgeLabel(e: FlowEdge): string {
  const n = e.target.name || '…';
  switch (e.target.kind) {
    case 'var':
      return `{{${n}}}`;
    case 'header':
      return `${n}:`;
    case 'query':
      return `?${n}=`;
    case 'gqlVar':
      return `$${n}`;
    default:
      return `body.${n}`;
  }
}

/** `{{name}}` references in a request. */
export function varsUsed(doc: ReqDoc): string[] {
  const t = buildTemplate(doc);
  const text = [t.url, ...t.headers.flatMap((h) => [h.key, h.value]), t.body ?? ''].join('\n');
  return [...new Set([...text.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)].map((m) => m[1]))];
}

/** `$name` variable declarations in a GraphQL request. */
export function gqlVarNames(doc: ReqDoc): string[] {
  if (doc.bodyKind !== 'graphql') return [];
  const decl = doc.gql.query.match(/\(([^)]*)\)/)?.[1] ?? '';
  return [...new Set([...decl.matchAll(/\$(\w+)/g)].map((m) => m[1]))];
}

/** {{vars}} a node uses that nothing provides (no wire, not from its session). */
export function missingVars(flow: Flow, node: FlowNode, doc: ReqDoc, sessions: Session[]): string[] {
  const s = sessions.find((x) => x.id === flow.sessionId);
  const fromSession = new Set(s ? Object.keys(toVariant(s).vars) : []);
  const wired = new Set(flow.edges.filter((e) => e.to === node.id && e.target.kind === 'var').map((e) => e.target.name));
  return varsUsed(doc).filter((v) => !fromSession.has(v) && !wired.has(v));
}

export function outputName(flow: Flow, nodeId: string, outputId: string): string {
  return flow.nodes.find((n) => n.id === nodeId)?.outputs.find((o) => o.id === outputId)?.name ?? '';
}

/** Turns a flow into the step list the Rust engine runs. */
export function buildSteps(flow: Flow, docs: ReqDoc[], sessions: Session[]) {
  return flow.nodes.flatMap((n) => {
    const doc = docs.find((d) => d.id === n.docId);
    if (!doc) return [];
    const s = sessions.find((x) => x.id === flow.sessionId);
    return [
      {
        id: n.id,
        name: doc.name,
        disabled: n.disabled,
        request: buildTemplate(doc),
        markers: usedMarkers(doc).map((m) => {
          const cfg = doc.markers[m] ?? emptyMarker();
          return { name: m, default: cfg.default, values: [], encoding: cfg.encoding };
        }),
        variant: s ? toVariant(s) : null,
        outputs: n.outputs.filter((o) => o.name.trim()).map((o) => ({ name: o.name.trim(), source: o.source, path: o.path })),
        inputs: flow.edges
          .filter((e) => e.to === n.id && e.outputId)
          .map((e) => ({ from: e.from, output: outputName(flow, e.from, e.outputId), target: e.target, transform: e.transform })),
      },
    ];
  });
}

/** Left-to-right layered layout by dependency depth. */
export function autoLayout(flow: Flow): Flow {
  const depth = new Map<string, number>();
  const visit = (id: string, seen: Set<string>): number => {
    if (depth.has(id)) return depth.get(id)!;
    if (seen.has(id)) return 0;
    seen.add(id);
    const parents = flow.edges.filter((e) => e.to === id).map((e) => e.from);
    const d = parents.length ? Math.max(...parents.map((p) => visit(p, seen) + 1)) : 0;
    depth.set(id, d);
    return d;
  };
  flow.nodes.forEach((n) => visit(n.id, new Set()));
  const rows = new Map<number, number>();
  return {
    ...flow,
    nodes: flow.nodes.map((n) => {
      const d = depth.get(n.id) ?? 0;
      const r = rows.get(d) ?? 0;
      rows.set(d, r + 1);
      return { ...n, x: 40 + d * 320, y: 40 + r * 190 };
    }),
  };
}

export interface Leaf {
  path: string;
  preview: string;
  kind: string;
}

/** Every value in a JSON document, as pickable paths (first array item only). */
export function jsonLeaves(v: unknown, prefix = '', out: Leaf[] = [], depth = 0): Leaf[] {
  if (out.length > 300 || depth > 8) return out;
  if (Array.isArray(v)) {
    if (prefix) out.push({ path: prefix, preview: `array(${v.length})`, kind: 'array' });
    if (v.length) jsonLeaves(v[0], `${prefix}[0]`, out, depth + 1);
  } else if (v && typeof v === 'object') {
    for (const [k, val] of Object.entries(v)) jsonLeaves(val, prefix ? `${prefix}.${k}` : k, out, depth + 1);
  } else {
    const s = typeof v === 'string' ? `"${v}"` : String(v);
    out.push({ path: prefix, preview: s.length > 60 ? s.slice(0, 60) + '…' : s, kind: v === null ? 'null' : typeof v });
  }
  return out;
}

export const lastSegment = (path: string) =>
  path
    .replace(/\[\d+\]/g, '')
    .split('.')
    .filter(Boolean)
    .pop()
    ?.replace(/[^\w]/g, '') || 'value';

// ------------------------------------------------------------ cURL import

function shellWords(input: string): string[] {
  const s = input.replace(/\\\r?\n/g, ' ');
  const out: string[] = [];
  let cur = '';
  let q: string | null = null;
  let has = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = null;
      else if (c === '\\' && q === '"' && i + 1 < s.length) cur += s[++i];
      else cur += c;
    } else if (c === "'" || c === '"') {
      q = c;
      has = true;
      if (c === "'" && s[i - 1] === '$') cur = cur.slice(0, -1);
    } else if (/\s/.test(c)) {
      if (cur || has) out.push(cur);
      cur = '';
      has = false;
    } else if (c === '\\' && i + 1 < s.length) cur += s[++i];
    else cur += c;
  }
  if (cur || has) out.push(cur);
  return out;
}

/** Builds a request from a "Copy as cURL" command (Chrome, Firefox, Safari, Burp). */
export function docFromCurl(text: string): ReqDoc | null {
  const w = shellWords(text.trim());
  if (!w.length || w[0] !== 'curl') return null;
  const doc = newDoc('Imported request');
  let method: string | null = null;
  let url = '';
  const headers: KV[] = [];
  let data: string | null = null;
  for (let i = 1; i < w.length; i++) {
    const a = w[i];
    const next = () => w[++i] ?? '';
    if (a === '-X' || a === '--request') method = next().toUpperCase();
    else if (a === '-H' || a === '--header') {
      const h = next();
      const j = h.indexOf(':');
      if (j > 0 && !/^content-length$/i.test(h.slice(0, j).trim())) headers.push(kv(h.slice(0, j).trim(), h.slice(j + 1).trim()));
    } else if (['-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode'].includes(a)) {
      const d = next();
      data = data == null ? d : `${data}&${d}`;
    } else if (a === '-b' || a === '--cookie') headers.push(kv('Cookie', next()));
    else if (a === '-u' || a === '--user') headers.push(kv('Authorization', `Basic ${btoa(next())}`));
    else if (a === '-A' || a === '--user-agent') headers.push(kv('User-Agent', next()));
    else if (a === '--url') url = next();
    else if (a.startsWith('-')) {
      if (['-o', '--output', '-e', '--referer', '-x', '--proxy', '-m', '--max-time', '--connect-timeout'].includes(a)) next();
    } else if (!url) url = a;
  }
  if (!url) return null;
  doc.url = url;
  doc.markers = {};
  doc.method = ((method ?? (data != null ? 'POST' : 'GET')) as ReqDoc['method']) || 'GET';
  try {
    const u = new URL(url);
    doc.name = `${doc.method} ${u.pathname.split('/').filter(Boolean).slice(-2).join('/') || u.host}`;
  } catch {
    /* keep default name */
  }
  const ct = headers.find((h) => h.key.toLowerCase() === 'content-type')?.value.toLowerCase() ?? '';
  if (data != null) {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(data);
    } catch {
      /* not JSON */
    }
    if (parsed && typeof parsed === 'object' && 'query' in (parsed as object) && typeof (parsed as { query: unknown }).query === 'string') {
      const p = parsed as { query: string; variables?: unknown; operationName?: string };
      doc.bodyKind = 'graphql';
      doc.gql = { query: p.query, variables: JSON.stringify(p.variables ?? {}, null, 2), operationName: p.operationName ?? '' };
    } else if (parsed !== null || ct.includes('json')) {
      doc.bodyKind = 'json';
      doc.body = parsed !== null ? JSON.stringify(parsed, null, 2) : data;
    } else if (ct.includes('x-www-form-urlencoded') || /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(data)) {
      doc.bodyKind = 'form';
      doc.form = data.split('&').map((p) => {
        const [k, ...v] = p.split('=');
        const dec = (x: string) => {
          try {
            return decodeURIComponent(x.replace(/\+/g, ' '));
          } catch {
            return x;
          }
        };
        return kv(dec(k), dec(v.join('=')));
      });
    } else {
      doc.bodyKind = 'text';
      doc.body = data;
    }
  } else {
    doc.bodyKind = 'none';
  }
  doc.headers = headers;
  return doc;
}

// -------------------------------------------------------------- templates

export interface FlowTemplate {
  id: string;
  title: string;
  blurb: string;
  build: () => { flow: Flow; docs: ReqDoc[] };
}

export const FLOW_TEMPLATES: FlowTemplate[] = [
  {
    id: 'login',
    title: 'Login → use token',
    blurb: 'Log in once, pass the token as a Bearer header to the next call.',
    build: () => {
      const login: ReqDoc = {
        ...newDoc('Login'),
        method: 'POST',
        url: 'https://api.example.test/auth/login',
        bodyKind: 'json',
        body: '{\n  "email": "alice@example.test",\n  "password": "{{password}}"\n}',
        markers: {},
      };
      const me: ReqDoc = { ...newDoc('Get my profile'), url: 'https://api.example.test/me', markers: {} };
      const out: OutputDef = { id: uid(), name: 'token', source: 'json', path: 'data.token' };
      const a: FlowNode = { id: uid(), docId: login.id, x: 40, y: 60, disabled: false, outputs: [out] };
      const b: FlowNode = { id: uid(), docId: me.id, x: 420, y: 60, disabled: false, outputs: [] };
      return {
        docs: [login, me],
        flow: {
          ...newFlow('Login → use token'),
          nodes: [a, b],
          edges: [{ id: uid(), from: a.id, outputId: out.id, to: b.id, target: { kind: 'header', name: 'Authorization' }, transform: { prefix: 'Bearer ', suffix: '', encoding: '' } }],
        },
      };
    },
  },
  {
    id: 'idor',
    title: 'IDOR check',
    blurb: 'Create an object as one user, then read it back as another.',
    build: () => {
      const create: ReqDoc = { ...newDoc('Create order (alice)'), method: 'POST', url: 'https://api.example.test/orders', bodyKind: 'json', body: '{\n  "item": "test"\n}', markers: {} };
      const read: ReqDoc = { ...newDoc('Read order (bob)'), url: 'https://api.example.test/orders/{{orderId}}', markers: {} };
      const out: OutputDef = { id: uid(), name: 'orderId', source: 'json', path: 'data.id' };
      const a: FlowNode = { id: uid(), docId: create.id, x: 40, y: 60, disabled: false, outputs: [out] };
      const b: FlowNode = { id: uid(), docId: read.id, x: 420, y: 60, disabled: false, outputs: [] };
      return {
        docs: [create, read],
        flow: {
          ...newFlow('IDOR check'),
          nodes: [a, b],
          edges: [{ id: uid(), from: a.id, outputId: out.id, to: b.id, target: { kind: 'var', name: 'orderId' }, transform: { prefix: '', suffix: '', encoding: '' } }],
        },
      };
    },
  },
  {
    id: 'gql',
    title: 'REST login → GraphQL query',
    blurb: 'Feed a REST token and an ID into a GraphQL query’s variables.',
    build: () => {
      const login: ReqDoc = { ...newDoc('Login'), method: 'POST', url: 'https://api.example.test/auth/login', bodyKind: 'json', body: '{\n  "email": "alice@example.test",\n  "password": "{{password}}"\n}', markers: {} };
      const q: ReqDoc = {
        ...newDoc('Get order (GraphQL)'),
        method: 'POST',
        url: 'https://api.example.test/graphql',
        bodyKind: 'graphql',
        markers: {},
        gql: { query: 'query Order($id: ID!) {\n  order(id: $id) {\n    id\n    total\n  }\n}\n', variables: '{\n  "id": ""\n}', operationName: 'Order' },
      };
      const tok: OutputDef = { id: uid(), name: 'token', source: 'json', path: 'data.token' };
      const uidOut: OutputDef = { id: uid(), name: 'lastOrderId', source: 'json', path: 'data.user.lastOrderId' };
      const a: FlowNode = { id: uid(), docId: login.id, x: 40, y: 60, disabled: false, outputs: [tok, uidOut] };
      const b: FlowNode = { id: uid(), docId: q.id, x: 420, y: 60, disabled: false, outputs: [] };
      return {
        docs: [login, q],
        flow: {
          ...newFlow('REST login → GraphQL'),
          nodes: [a, b],
          edges: [
            { id: uid(), from: a.id, outputId: tok.id, to: b.id, target: { kind: 'header', name: 'Authorization' }, transform: { prefix: 'Bearer ', suffix: '', encoding: '' } },
            { id: uid(), from: a.id, outputId: uidOut.id, to: b.id, target: { kind: 'gqlVar', name: 'id' }, transform: { prefix: '', suffix: '', encoding: '' } },
          ],
        },
      };
    },
  },
];
