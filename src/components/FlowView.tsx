import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MiniMap,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  applyNodeChanges,
  getBezierPath,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeProps,
  type FinalConnectionState,
  type Node,
  type NodeChange,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FLOW_TEMPLATES,
  OUTPUT_SOURCES,
  TARGET_KINDS,
  autoLayout,
  buildSteps,
  docFromCurl,
  edgeLabel,
  gqlVarNames,
  jsonLeaves,
  lastSegment,
  missingVars,
  outputName,
  varsUsed,
  type Flow,
  type FlowEdge,
  type FlowNode,
  type OutputDef,
  type OutputSource,
  type StepState,
  type TargetKind,
} from '../flows';
import type { Session } from '../sessions';
import { newDoc, uid, type ReqDoc, type Settings } from '../types';
import { Icon } from './Icon';
import { ResponseView, statusClass } from './Results';

interface Props {
  flow: Flow;
  onChange: (f: Flow) => void;
  docs: ReqDoc[];
  sessions: Session[];
  settings: Settings;
  addDocs: (d: ReqDoc[]) => void;
  updateDoc: (d: ReqDoc) => void;
  openDoc: (id: string) => void;
  toast: (m: string) => void;
  /** Set by the console's Open button: load the cached run and select this node. */
  focus?: { nodeId: string | null; nonce: number };
}

/** Last run per flow, kept across navigation (not persisted). */
const runCache = new Map<string, { steps: Record<string, StepState>; order: string[] }>();

/** Puts a past run (rebuilt from the console) where the canvas will pick it up. */
export function primeFlowRun(flowId: string, steps: Record<string, StepState>, order: string[]) {
  runCache.set(flowId, { steps, order });
}

const COMMON_HEADERS = ['Authorization', 'Cookie', 'X-Api-Key', 'X-CSRF-Token', 'X-Auth-Token', 'X-Tenant-Id', 'X-Request-Id'];

const methodOf = (d?: ReqDoc) => (d ? (d.bodyKind === 'graphql' ? 'GQL' : d.method) : '—');
const short = (u: string) => u.replace(/^https?:\/\//, '');
const asText = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

function applyTransform(v: unknown, t: FlowEdge['transform']) {
  let s = asText(v);
  if (t.encoding === 'url') s = encodeURIComponent(s);
  if (t.encoding === 'base64') s = btoa(String.fromCharCode(...new TextEncoder().encode(s)));
  return `${t.prefix}${s}${t.suffix}`;
}

// ------------------------------------------------------------------ nodes

type NodeData = {
  node: FlowNode;
  doc?: ReqDoc;
  step?: StepState;
  missing: string[];
  session?: Session;
};
type RNode = Node<NodeData, 'req'>;

function StatusLine({ step }: { step?: StepState }) {
  if (!step) return <span className="fn-state idle">Not run</span>;
  if (step.state === 'running')
    return (
      <span className="fn-state running">
        <i className="spinner" /> Running
      </span>
    );
  if (step.state === 'skipped') return <span className="fn-state idle">Skipped</span>;
  const r = step.result;
  if (!r) return <span className="fn-state bad">{step.error ?? 'Failed'}</span>;
  return (
    <span className={`fn-state ${step.state === 'done' ? 'ok' : 'bad'}`}>
      <span className={`status ${statusClass(r.status)}`}>{r.status ?? 'ERR'}</span> · {r.timeMs} ms
      {step.error && step.state === 'failed' && r.status && r.status < 400 ? ' · GraphQL error' : ''}
    </span>
  );
}

function RequestNode({ data, selected }: NodeProps<RNode>) {
  const { node, doc, step, missing, session } = data;
  const m = methodOf(doc);
  return (
    <div className={`fnode ${selected ? 'sel' : ''} ${node.disabled ? 'off' : ''} st-${step?.state ?? 'idle'}`}>
      <Handle type="target" position={Position.Left} id="in" className="h-in" />
      <div className="fn-head">
        <span className={`fn-verb v-${m}`}>{m}</span>
        <span className="fn-name">{doc?.name ?? 'Missing request'}</span>
        {missing.length > 0 && <span className="miss-dot" title={`Nothing provides ${missing.map((v) => `{{${v}}}`).join(', ')}`} />}
      </div>
      <div className="fn-url">{doc ? short(doc.url) || '—' : 'This request was deleted'}</div>
      <div className="fn-meta">
        <StatusLine step={step} />
        {session && (
          <span className="fn-session">
            <span className="sdot" style={{ background: session.color }} />
            {session.name}
          </span>
        )}
      </div>
      <div className="fn-outs">
        {node.outputs.map((o) => {
          const v = step?.outputs?.[o.name];
          return (
            <div key={o.id} className="fn-out">
              <span className="fn-out-name">{o.name || 'unnamed'}</span>
              {v !== undefined && <span className="fn-out-val">{asText(v).slice(0, 18)}</span>}
              <Handle type="source" position={Position.Right} id={o.id} className="h-out" />
            </div>
          );
        })}
        {node.outputs.length === 0 && (
          <div className="fn-out empty">
            <span>Drag to connect</span>
            <Handle type="source" position={Position.Right} id="any" className="h-out" />
          </div>
        )}
      </div>
    </div>
  );
}

type WireData = { label: string; value?: string; live: boolean; pending: boolean; offset: number; onSelect: (id: string) => void };
type REdge = Edge<WireData, 'wire'>;

function Wire({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, selected }: EdgeProps<REdge>) {
  const [path, lx, ly] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  return (
    <>
      <BaseEdge id={id} path={path} className={`wire ${data?.live ? 'live' : ''} ${data?.pending ? 'pending' : ''} ${selected ? 'sel' : ''}`} interactionWidth={18} />
      <EdgeLabelRenderer>
        <div
          className={`wire-label nodrag nopan ${data?.live ? 'live' : ''} ${selected ? 'sel' : ''} ${data?.pending ? 'pending' : ''}`}
          style={{ transform: `translate(-50%, -50%) translate(${lx}px, ${ly + (data?.offset ?? 0)}px)` }}
          title={data?.value ? `Last value: ${data.value}` : 'Not run yet'}
          onClick={() => data?.onSelect(id)}
        >
          {data?.label}
        </div>
      </EdgeLabelRenderer>
    </>
  );
}

const nodeTypes = { req: RequestNode };
const edgeTypes = { wire: Wire };

// ----------------------------------------------------------------- picker

function Picker({
  x,
  y,
  docs,
  onPick,
  onNew,
  onCurl,
  onClose,
}: {
  x: number;
  y: number;
  docs: ReqDoc[];
  onPick: (id: string) => void;
  onNew: (kind: 'rest' | 'gql') => void;
  onCurl: (text: string) => string | null;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const [curl, setCurl] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const list = docs.filter((d) => !q || d.name.toLowerCase().includes(q.toLowerCase()) || d.url.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="picker nodrag nowheel" style={{ left: x, top: y }} onMouseDown={(e) => e.stopPropagation()}>
      {curl === null ? (
        <>
          <input
            autoFocus
            placeholder="Search requests"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
              if (e.key === 'Enter' && list[0]) onPick(list[0].id);
            }}
          />
          <ul>
            {list.length === 0 && <li className="hint">No matching requests</li>}
            {list.slice(0, 40).map((d) => (
              <li key={d.id} onClick={() => onPick(d.id)}>
                <span className={`fn-verb v-${methodOf(d)}`}>{methodOf(d)}</span>
                <span className="grow ellipsis">{d.name}</span>
              </li>
            ))}
          </ul>
          <div className="picker-foot">
            <button className="small" onClick={() => onNew('rest')}>
              <Icon name="plus" size={13} /> REST
            </button>
            <button className="small" onClick={() => onNew('gql')}>
              <Icon name="plus" size={13} /> GraphQL
            </button>
            <button className="small" onClick={() => setCurl('')}>
              Paste cURL
            </button>
          </div>
        </>
      ) : (
        <>
          <textarea
            autoFocus
            className="curl"
            spellCheck={false}
            placeholder={"curl 'https://api.example.test/orders' -H 'authorization: Bearer …'"}
            value={curl}
            onChange={(e) => (setCurl(e.target.value), setErr(null))}
          />
          {err && <div className="field-error">{err}</div>}
          <div className="picker-foot">
            <button className="small ghost" onClick={() => setCurl(null)}>
              Back
            </button>
            <span className="grow" />
            <button
              className="small primary"
              onClick={() => {
                const e = onCurl(curl);
                if (e) setErr(e);
              }}
            >
              Import
            </button>
          </div>
        </>
      )}
    </div>
  );
}

// -------------------------------------------------------------- inspector

function NodeInspector({
  flow,
  node,
  doc,
  step,
  sessions,
  commit,
  updateDoc,
  openDoc,
  runStep,
  running,
  remove,
  duplicate,
}: {
  flow: Flow;
  node: FlowNode;
  doc?: ReqDoc;
  step?: StepState;
  sessions: Session[];
  commit: (f: Flow) => void;
  updateDoc: (d: ReqDoc) => void;
  openDoc: (id: string) => void;
  runStep: () => void;
  running: boolean;
  remove: () => void;
  duplicate: () => void;
}) {
  const [pickTab, setPickTab] = useState<'body' | 'headers'>('body');
  const setNode = (patch: Partial<FlowNode>) => commit({ ...flow, nodes: flow.nodes.map((n) => (n.id === node.id ? { ...n, ...patch } : n)) });
  const setOut = (id: string, patch: Partial<OutputDef>) => setNode({ outputs: node.outputs.map((o) => (o.id === id ? { ...o, ...patch } : o)) });
  const addOut = (o: Omit<OutputDef, 'id'>) => {
    let name = o.name;
    let i = 2;
    while (node.outputs.some((x) => x.name === name)) name = `${o.name}${i++}`;
    setNode({ outputs: [...node.outputs, { ...o, name, id: uid() }] });
  };
  const missing = doc ? missingVars(flow, node, doc, sessions) : [];
  const incoming = flow.edges.filter((e) => e.to === node.id);
  const body = step?.result?.body ?? '';
  const leaves = useMemo(() => {
    try {
      return jsonLeaves(JSON.parse(body));
    } catch {
      return null;
    }
  }, [body]);

  if (!doc)
    return (
      <div className="insp-body">
        <p className="hint">This node’s request was deleted.</p>
        <button className="danger" onClick={remove}>
          <Icon name="trash" size={14} /> Remove node
        </button>
      </div>
    );

  return (
    <div className="insp-body">
      <div className="insp-title">
        <span className={`fn-verb v-${methodOf(doc)}`}>{methodOf(doc)}</span>
        <strong className="grow ellipsis">{doc.name}</strong>
      </div>
      <div className="hint ellipsis">{short(doc.url)}</div>
      <div className="insp-actions">
        <button className="small" onClick={runStep} disabled={running} title="Run only this step, using the last values from earlier steps">
          <Icon name="play" size={11} /> Run step
        </button>
        <button className="small" onClick={() => openDoc(doc.id)}>
          Edit request
        </button>
        <button className="small icon-only" title="Duplicate (⌘D)" onClick={duplicate}>
          <Icon name="copy" size={13} />
        </button>
        <button className="small icon-only danger-text" title="Remove (Delete)" onClick={remove}>
          <Icon name="trash" size={13} />
        </button>
      </div>
      <label className="switch-row">
        <input type="checkbox" checked={!node.disabled} onChange={(e) => setNode({ disabled: !e.target.checked })} />
        <span className="switch" />
        <span>{node.disabled ? 'Skipped when the flow runs' : 'Runs with the flow'}</span>
      </label>

      <section>
        <h4>Send as</h4>
        <select value={doc.sessionId ?? ''} onChange={(e) => updateDoc({ ...doc, sessionId: e.target.value || null })}>
          <option value="">No session</option>
          {sessions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </section>

      {(incoming.length > 0 || missing.length > 0) && (
        <section>
          <h4>Inputs</h4>
          {incoming.map((e) => (
            <div key={e.id} className="io-row">
              <span className="muted ellipsis">
                {flow.nodes.find((n) => n.id === e.from) ? outputName(flow, e.from, e.outputId) || '(pick output)' : '?'}
              </span>
              <Icon name="send" size={12} />
              <code>{edgeLabel(e)}</code>
            </div>
          ))}
          {missing.length > 0 && (
            <div className="warn-box">
              Nothing provides {missing.map((v) => `{{${v}}}`).join(', ')}. Wire an output into it, or add it as a session variable.
            </div>
          )}
        </section>
      )}

      <section>
        <h4>
          Outputs <span className="hint">values later steps can use</span>
        </h4>
        {node.outputs.length === 0 && <p className="hint">None yet. Add one, or run the step and pick from its response below.</p>}
        {node.outputs.map((o) => {
          const v = step?.outputs?.[o.name];
          return (
            <div key={o.id} className="out-row">
              <input className="out-name" value={o.name} placeholder="name" onChange={(e) => setOut(o.id, { name: e.target.value.replace(/[^\w.-]/g, '') })} />
              <select value={o.source} onChange={(e) => setOut(o.id, { source: e.target.value as OutputSource })}>
                {OUTPUT_SOURCES.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
              <button className="icon-btn" title="Remove output" onClick={() => setNode({ outputs: node.outputs.filter((x) => x.id !== o.id) })}>
                <Icon name="close" size={13} />
              </button>
              {o.source !== 'status' && (
                <input className="out-path" value={o.path} placeholder={OUTPUT_SOURCES.find((s) => s.id === o.source)?.placeholder} onChange={(e) => setOut(o.id, { path: e.target.value })} />
              )}
              {v !== undefined && <div className="out-val">= {asText(v).slice(0, 80)}</div>}
              {step?.result && v === undefined && o.name && <div className="out-val miss">not found in last response</div>}
            </div>
          );
        })}
        <button className="small" onClick={() => addOut({ name: 'value', source: 'json', path: '' })}>
          <Icon name="plus" size={13} /> Add output
        </button>
      </section>

      <section>
        <h4>Pick from last response</h4>
        {!step?.result ? (
          <p className="hint">Run this step, then click any value in its response to turn it into an output.</p>
        ) : (
          <>
            <div className="seg small">
              <button className={pickTab === 'body' ? 'on' : ''} onClick={() => setPickTab('body')}>
                Body
              </button>
              <button className={pickTab === 'headers' ? 'on' : ''} onClick={() => setPickTab('headers')}>
                Headers
              </button>
            </div>
            <ul className="leaves">
              {pickTab === 'body' &&
                (leaves ? (
                  leaves.map((l) => (
                    <li key={l.path} onClick={() => addOut({ name: lastSegment(l.path), source: 'json', path: l.path })} title="Add as output">
                      <code className="leaf-path">{l.path}</code>
                      <span className={`leaf-val k-${l.kind}`}>{l.preview}</span>
                      <Icon name="plus" size={12} />
                    </li>
                  ))
                ) : (
                  <li className="hint">The body isn’t JSON. Add a Regex output instead.</li>
                ))}
              {pickTab === 'headers' &&
                step.result.headers.map(([k, v], i) => {
                  const isCookie = k.toLowerCase() === 'set-cookie';
                  const cookie = isCookie ? v.split(';')[0].split('=')[0].trim() : '';
                  return (
                    <li
                      key={i}
                      onClick={() =>
                        isCookie
                          ? addOut({ name: cookie.replace(/[^\w]/g, '') || 'cookie', source: 'cookie', path: cookie })
                          : addOut({ name: k.replace(/[^\w]/g, ''), source: 'header', path: k })
                      }
                    >
                      <code className="leaf-path">{isCookie ? `cookie ${cookie}` : k}</code>
                      <span className="leaf-val">{v.slice(0, 40)}</span>
                      <Icon name="plus" size={12} />
                    </li>
                  );
                })}
            </ul>
          </>
        )}
      </section>
    </div>
  );
}

function EdgeInspector({ flow, edge, docs, steps, commit, remove }: { flow: Flow; edge: FlowEdge; docs: ReqDoc[]; steps: Record<string, StepState>; commit: (f: Flow) => void; remove: () => void }) {
  const from = flow.nodes.find((n) => n.id === edge.from);
  const to = flow.nodes.find((n) => n.id === edge.to);
  const fromDoc = docs.find((d) => d.id === from?.docId);
  const toDoc = docs.find((d) => d.id === to?.docId);
  const set = (patch: Partial<FlowEdge>) => commit({ ...flow, edges: flow.edges.map((e) => (e.id === edge.id ? { ...e, ...patch } : e)) });
  const name = outputName(flow, edge.from, edge.outputId);
  const value = name ? steps[edge.from]?.outputs?.[name] : undefined;
  const suggestions =
    edge.target.kind === 'gqlVar'
      ? toDoc
        ? gqlVarNames(toDoc)
        : []
      : edge.target.kind === 'var'
        ? toDoc
          ? varsUsed(toDoc)
          : []
        : edge.target.kind === 'header'
          ? COMMON_HEADERS
          : [];

  return (
    <div className="insp-body">
      <div className="insp-title">
        <Icon name="send" size={14} />
        <strong>Wire</strong>
      </div>
      <section>
        <h4>From</h4>
        <div className="hint ellipsis">{fromDoc?.name ?? '?'}</div>
        <select value={edge.outputId} onChange={(e) => set({ outputId: e.target.value })}>
          {!edge.outputId && <option value="">Choose an output…</option>}
          {from?.outputs.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name} — {OUTPUT_SOURCES.find((s) => s.id === o.source)?.label} {o.path}
            </option>
          ))}
        </select>
        {from && from.outputs.length === 0 && <div className="warn-box">That step has no outputs yet. Select it and add one.</div>}
      </section>

      <section>
        <h4>Into</h4>
        <div className="hint ellipsis">{toDoc?.name ?? '?'}</div>
        <div className="kind-pills">
          {TARGET_KINDS.filter((k) => k.id !== 'gqlVar' || toDoc?.bodyKind === 'graphql').map((k) => (
            <button key={k.id} className={edge.target.kind === k.id ? 'on' : ''} onClick={() => set({ target: { ...edge.target, kind: k.id as TargetKind } })}>
              {k.label}
            </button>
          ))}
        </div>
        <input
          list={`sugg-${edge.id}`}
          value={edge.target.name}
          placeholder={edge.target.kind === 'header' ? 'Authorization' : edge.target.kind === 'jsonBody' ? 'user.id' : 'name'}
          onChange={(e) => set({ target: { ...edge.target, name: e.target.value } })}
        />
        <datalist id={`sugg-${edge.id}`}>
          {suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
        <p className="hint">
          {edge.target.kind === 'var' && <>Fills {'{{' + (edge.target.name || 'name') + '}}'} anywhere in the request.</>}
          {edge.target.kind === 'header' && <>Sets this header, replacing one with the same name.</>}
          {edge.target.kind === 'query' && <>Appends ?{edge.target.name || 'name'}= to the URL.</>}
          {edge.target.kind === 'gqlVar' && <>Sets variables.{edge.target.name || 'name'}. Numbers stay numbers.</>}
          {edge.target.kind === 'jsonBody' && <>Sets a field in the JSON body, e.g. user.id.</>}
        </p>
      </section>

      <section>
        <h4>Transform</h4>
        <div className="row gap">
          <input className="grow" placeholder="prefix" value={edge.transform.prefix} onChange={(e) => set({ transform: { ...edge.transform, prefix: e.target.value } })} />
          <input className="grow" placeholder="suffix" value={edge.transform.suffix} onChange={(e) => set({ transform: { ...edge.transform, suffix: e.target.value } })} />
        </div>
        <div className="row gap wrap">
          {edge.target.kind === 'header' && !edge.transform.prefix && (
            <button className="small" onClick={() => set({ transform: { ...edge.transform, prefix: 'Bearer ' } })}>
              + Bearer prefix
            </button>
          )}
          <select value={edge.transform.encoding} onChange={(e) => set({ transform: { ...edge.transform, encoding: e.target.value as FlowEdge['transform']['encoding'] } })}>
            <option value="">No encoding</option>
            <option value="url">URL-encode</option>
            <option value="base64">Base64</option>
          </select>
        </div>
      </section>

      <section>
        <h4>Preview</h4>
        <code className="preview">{value !== undefined ? applyTransform(value, edge.transform) : 'Run the flow to see the value'}</code>
      </section>

      <button className="danger" onClick={remove}>
        <Icon name="trash" size={14} /> Remove wire
      </button>
    </div>
  );
}

// ----------------------------------------------------------------- canvas

function Canvas(props: Props) {
  const { flow, onChange, docs, sessions, settings, addDocs, updateDoc, openDoc, toast, focus } = props;
  const rf = useReactFlow();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [sel, setSel] = useState<{ kind: 'node' | 'edge'; id: string } | null>(null);
  const cached = runCache.get(flow.id);
  const [steps, setSteps] = useState<Record<string, StepState>>(cached?.steps ?? {});
  const [order, setOrder] = useState<string[]>(cached?.order ?? []);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [picker, setPicker] = useState<{ x: number; y: number; at: { x: number; y: number }; from?: { node: string; handle: string | null } } | null>(null);
  const [drawerOpen, setDrawerOpen] = useState((cached?.order.length ?? 0) > 0);
  const [focusStep, setFocusStep] = useState<string | null>(null);
  const past = useRef<Flow[]>([]);
  const future = useRef<Flow[]>([]);
  const runIdRef = useRef<string | null>(null);
  const flowRef = useRef(flow);
  flowRef.current = flow;

  useEffect(() => {
    runCache.set(flow.id, { steps, order });
  }, [flow.id, steps, order]);
  useEffect(() => {
    if (!focus) return;
    const c = runCache.get(flow.id);
    if (c) {
      setSteps(c.steps);
      setOrder(c.order);
    }
    setDrawerOpen(true);
    if (focus.nodeId) {
      setSel({ kind: 'node', id: focus.nodeId });
      setFocusStep(focus.nodeId);
      const n = flowRef.current.nodes.find((x) => x.id === focus.nodeId);
      if (n) setTimeout(() => rf.setCenter(n.x + 120, n.y + 60, { zoom: rf.getZoom(), duration: 400 }), 60);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.nonce]);

  const commit = useCallback(
    (next: Flow, record = true) => {
      if (record) {
        past.current = [...past.current.slice(-99), flowRef.current];
        future.current = [];
      }
      onChange(next);
    },
    [onChange],
  );
  const undo = () => {
    const prev = past.current.pop();
    if (!prev) return;
    future.current.push(flowRef.current);
    onChange(prev);
  };
  const redo = () => {
    const next = future.current.pop();
    if (!next) return;
    past.current.push(flowRef.current);
    onChange(next);
  };

  // ---- run events
  useEffect(() => {
    const u1 = listen<{ runId: string; nodeId: string; state: StepState['state']; result: StepState['result']; outputs: Record<string, unknown>; inputs: Record<string, string>; error: string | null }>(
      'flow://step',
      (e) => {
        const p = e.payload;
        if (p.runId !== runIdRef.current) return;
        setSteps((s) => ({ ...s, [p.nodeId]: { state: p.state, result: p.result, outputs: p.outputs, inputs: p.inputs, error: p.error } }));
        setOrder((o) => (o.includes(p.nodeId) ? o : [...o, p.nodeId]));
        if (p.state !== 'running') setFocusStep(p.nodeId);
      },
    );
    const u2 = listen<{ runId: string; cancelled: boolean; error: string | null }>('flow://done', (e) => {
      if (e.payload.runId !== runIdRef.current) return;
      setRunning(false);
      if (e.payload.error) setRunError(e.payload.error);
    });
    return () => {
      u1.then((f) => f()).catch(() => {});
      u2.then((f) => f()).catch(() => {});
    };
  }, []);

  const run = async (only?: string) => {
    const runId = uid();
    runIdRef.current = runId;
    setRunError(null);
    if (!only) {
      setSteps({});
      setOrder([]);
    }
    setRunning(true);
    setDrawerOpen(true);
    try {
      await invoke('run_flow', {
        job: {
          runId,
          steps: buildSteps(flow, docs, sessions),
          settings: { ...settings, bodyPreviewBytes: Math.max(settings.bodyPreviewBytes, 8 * 1024 * 1024) },
          only: only ?? null,
          seed: only ? Object.fromEntries(Object.entries(steps).map(([k, v]) => [k, v.outputs ?? {}])) : {},
          console: { kind: 'flow', label: only ? `${flow.name} · ${docs.find((d) => d.id === flow.nodes.find((n) => n.id === only)?.docId)?.name ?? 'step'}` : flow.name, flowId: flow.id, runId },
        },
      });
    } catch (e) {
      setRunning(false);
      setRunError(String(e));
    }
  };
  const stop = () => invoke('stop_flow').catch(() => {});

  // ---- graph edits
  const addNode = (docId: string, at: { x: number; y: number }, from?: { node: string; handle: string | null }) => {
    const n: FlowNode = { id: uid(), docId, x: at.x, y: at.y, disabled: false, outputs: [] };
    let edges = flow.edges;
    if (from) {
      const src = flow.nodes.find((x) => x.id === from.node);
      const outId = from.handle && from.handle !== 'any' ? from.handle : '';
      const outName = src?.outputs.find((o) => o.id === outId)?.name ?? '';
      edges = [...edges, { id: uid(), from: from.node, outputId: outId, to: n.id, target: { kind: 'var', name: outName }, transform: { prefix: '', suffix: '', encoding: '' } }];
    }
    commit({ ...flow, nodes: [...flow.nodes, n], edges });
    setSel({ kind: 'node', id: n.id });
    setPicker(null);
  };
  const removeIds = (nodeIds: string[], edgeIds: string[]) => {
    if (!nodeIds.length && !edgeIds.length) return;
    commit({
      ...flow,
      nodes: flow.nodes.filter((n) => !nodeIds.includes(n.id)),
      edges: flow.edges.filter((e) => !edgeIds.includes(e.id) && !nodeIds.includes(e.from) && !nodeIds.includes(e.to)),
    });
    setSel(null);
  };
  const duplicate = (id: string) => {
    const n = flow.nodes.find((x) => x.id === id);
    if (!n) return;
    const copy: FlowNode = { ...structuredClone(n), id: uid(), x: n.x + 40, y: n.y + 40, outputs: n.outputs.map((o) => ({ ...o, id: uid() })) };
    commit({ ...flow, nodes: [...flow.nodes, copy] });
    setSel({ kind: 'node', id: copy.id });
  };

  const newRequest = (kind: 'rest' | 'gql'): ReqDoc => {
    const d = newDoc(kind === 'gql' ? 'New GraphQL request' : 'New request');
    d.url = 'https://';
    d.markers = {};
    if (kind === 'gql') {
      d.method = 'POST';
      d.bodyKind = 'graphql';
      d.gql = { query: '', variables: '{}', operationName: '' };
    }
    return d;
  };

  const openPickerAt = (clientX: number, clientY: number, from?: { node: string; handle: string | null }) => {
    const r = wrapRef.current!.getBoundingClientRect();
    const at = rf.screenToFlowPosition({ x: clientX, y: clientY });
    setPicker({ x: Math.min(clientX - r.left, r.width - 330), y: Math.min(clientY - r.top, r.height - 360), at, from });
  };

  // ---- react flow wiring
  const [rfNodes, setRfNodes] = useState<RNode[]>([]);
  useEffect(() => {
    setRfNodes((prev) => {
      const old = new Map(prev.map((p) => [p.id, p]));
      return flow.nodes.map((n) => {
        const doc = docs.find((d) => d.id === n.docId);
        return {
          ...(old.get(n.id) ?? {}),
          id: n.id,
          type: 'req' as const,
          position: { x: n.x, y: n.y },
          selected: sel?.kind === 'node' && sel.id === n.id,
          data: {
            node: n,
            doc,
            step: steps[n.id],
            missing: doc ? missingVars(flow, n, doc, sessions) : [],
            session: sessions.find((s) => s.id === doc?.sessionId),
          },
        };
      });
    });
  }, [flow, docs, sessions, steps, sel]);

  const selectEdge = useCallback((id: string) => setSel({ kind: 'edge', id }), []);
  const rfEdges: REdge[] = useMemo(
    () =>
      flow.edges.map((e) => {
        const siblings = flow.edges.filter((x) => x.from === e.from && x.to === e.to);
        const k = siblings.findIndex((x) => x.id === e.id);
        const offset = (k - (siblings.length - 1) / 2) * 24;
        const src = flow.nodes.find((n) => n.id === e.from);
        const handle = src?.outputs.some((o) => o.id === e.outputId) ? e.outputId : (src?.outputs[0]?.id ?? 'any');
        const name = outputName(flow, e.from, e.outputId);
        const v = name ? steps[e.from]?.outputs?.[name] : undefined;
        return {
          id: e.id,
          source: e.from,
          sourceHandle: handle,
          target: e.to,
          targetHandle: 'in',
          type: 'wire' as const,
          selected: sel?.kind === 'edge' && sel.id === e.id,
          data: { label: edgeLabel(e), value: v !== undefined ? applyTransform(v, e.transform) : undefined, live: v !== undefined, pending: !e.outputId, offset, onSelect: selectEdge },
        };
      }),
    [flow, steps, sel, selectEdge],
  );

  const onNodesChange = (changes: NodeChange<RNode>[]) => {
    setRfNodes((ns) => applyNodeChanges(changes, ns));
    let next = flow;
    let moved = false;
    for (const c of changes) {
      if (c.type === 'position' && c.position) {
        const p = c.position;
        next = { ...next, nodes: next.nodes.map((n) => (n.id === c.id ? { ...n, x: Math.round(p.x), y: Math.round(p.y) } : n)) };
        moved = true;
      }
      if (c.type === 'select' && c.selected) setSel({ kind: 'node', id: c.id });
    }
    if (moved) commit(next, false);
  };

  const onConnect = (c: Connection) => {
    if (!c.source || !c.target || c.source === c.target) return;
    const src = flow.nodes.find((n) => n.id === c.source);
    const dst = flow.nodes.find((n) => n.id === c.target);
    const outId = c.sourceHandle && c.sourceHandle !== 'any' ? c.sourceHandle : '';
    const outName = src?.outputs.find((o) => o.id === outId)?.name ?? '';
    const dstDoc = docs.find((d) => d.id === dst?.docId);
    const kind: TargetKind = dstDoc && gqlVarNames(dstDoc).includes(outName) ? 'gqlVar' : 'var';
    const e: FlowEdge = { id: uid(), from: c.source, outputId: outId, to: c.target, target: { kind, name: outName }, transform: { prefix: '', suffix: '', encoding: '' } };
    commit({ ...flow, edges: [...flow.edges, e] });
    setSel({ kind: 'edge', id: e.id });
  };

  const onConnectEnd = (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
    if (state.isValid || !state.fromNode || state.fromHandle?.type !== 'source') return;
    const pt = 'changedTouches' in event ? event.changedTouches[0] : event;
    openPickerAt(pt.clientX, pt.clientY, { node: state.fromNode.id, handle: state.fromHandle?.id ?? null });
  };

  // ---- keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea, select, .cm-editor, [contenteditable="true"]')) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (mod && e.key.toLowerCase() === 'd' && sel?.kind === 'node') {
        e.preventDefault();
        duplicate(sel.id);
      } else if (mod && e.key === 'Enter') {
        e.preventDefault();
        if (!running) run();
      } else if (e.key === 'Escape') {
        setPicker(null);
        setSel(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const applyTemplate = (id: string) => {
    const t = FLOW_TEMPLATES.find((x) => x.id === id)!;
    const { flow: f, docs: newDocs } = t.build();
    addDocs(newDocs);
    const dy = flow.nodes.length ? Math.max(...flow.nodes.map((n) => n.y)) + 220 : 0;
    commit({ ...flow, name: flow.nodes.length ? flow.name : f.name, nodes: [...flow.nodes, ...f.nodes.map((n) => ({ ...n, y: n.y + dy }))], edges: [...flow.edges, ...f.edges] });
    setTimeout(() => rf.fitView({ padding: 0.3, duration: 300 }), 50);
  };

  const selNode = sel?.kind === 'node' ? flow.nodes.find((n) => n.id === sel.id) : undefined;
  const selEdge = sel?.kind === 'edge' ? flow.edges.find((e) => e.id === sel.id) : undefined;
  const focused = focusStep ? steps[focusStep] : undefined;

  return (
    <div className="flow-layout">
      <div className="flow-main">
        <div
          className="flow-canvas"
          ref={wrapRef}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes('application/trident-doc')) e.preventDefault();
          }}
          onDrop={(e) => {
            const id = e.dataTransfer.getData('application/trident-doc');
            if (!id) return;
            e.preventDefault();
            addNode(id, rf.screenToFlowPosition({ x: e.clientX - 110, y: e.clientY - 30 }));
          }}
          onDoubleClick={(e) => {
            if ((e.target as HTMLElement).classList.contains('react-flow__pane')) openPickerAt(e.clientX, e.clientY);
          }}
        >
          <ReactFlow<RNode, REdge>
            nodes={rfNodes}
            edges={rfEdges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            colorMode="dark"
            onNodesChange={onNodesChange}
            onEdgesChange={(changes) => {
              for (const c of changes) if (c.type === 'select' && c.selected) setSel({ kind: 'edge', id: c.id });
            }}
            onNodeDragStart={() => {
              past.current = [...past.current.slice(-99), flowRef.current];
              future.current = [];
            }}
            onConnect={onConnect}
            onConnectEnd={onConnectEnd}
            onDelete={({ nodes, edges }) => removeIds(nodes.map((n) => n.id), edges.map((e) => e.id))}
            onPaneClick={() => (setSel(null), setPicker(null))}
            deleteKeyCode={['Backspace', 'Delete']}
            zoomOnDoubleClick={false}
            fitView
            fitViewOptions={{ padding: 0.3, maxZoom: 1.1 }}
            minZoom={0.3}
            maxZoom={1.8}
            snapToGrid
            snapGrid={[10, 10]}
            proOptions={{ hideAttribution: true }}
            defaultEdgeOptions={{ type: 'wire' }}
            connectionLineStyle={{ stroke: '#a0a2a8', strokeWidth: 1.6 }}
          >
            <Background variant={BackgroundVariant.Dots} gap={18} size={1.2} color="#2c2d31" />
            <Controls showInteractive={false} position="bottom-left" />
            <MiniMap pannable zoomable position="bottom-right" nodeColor={() => '#2a2b2f'} maskColor="rgba(17,18,19,0.7)" style={{ width: 150, height: 96 }} />
            <Panel position="top-left" className="flow-toolbar">
              <button className="small" onClick={() => openPickerAt((wrapRef.current?.getBoundingClientRect().left ?? 0) + 60, (wrapRef.current?.getBoundingClientRect().top ?? 0) + 60)}>
                <Icon name="plus" size={14} /> Add request
              </button>
              <button className="small icon-only" title="Auto-layout" onClick={() => (commit(autoLayout(flow)), setTimeout(() => rf.fitView({ padding: 0.3, duration: 300 }), 30))}>
                <Icon name="layout" size={15} />
              </button>
              <button className="small icon-only" title="Undo (⌘Z)" onClick={undo}>
                <Icon name="undo" size={15} />
              </button>
              <button className="small icon-only" title="Redo (⇧⌘Z)" onClick={redo}>
                <Icon name="redo" size={15} />
              </button>
            </Panel>
            <Panel position="top-right" className="flow-toolbar">
              {running ? (
                <button className="stop-btn small" onClick={stop}>
                  <Icon name="stop" size={11} /> Stop
                </button>
              ) : (
                <button className="run-btn" onClick={() => run()} disabled={!flow.nodes.length} title="Run flow (⌘↵)">
                  <Icon name="play" size={11} /> Run flow
                </button>
              )}
            </Panel>
          </ReactFlow>

          {flow.nodes.length === 0 && (
            <div className="flow-empty">
              <div className="empty-ico">
                <Icon name="flow" size={22} />
              </div>
              <h3>Chain requests together</h3>
              <p className="hint">Drag requests in from the sidebar, double-click the canvas, or start from a template.</p>
              <div className="tpl-grid">
                {FLOW_TEMPLATES.map((t) => (
                  <button key={t.id} className="tpl" onClick={() => applyTemplate(t.id)}>
                    <strong>{t.title}</strong>
                    <span>{t.blurb}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {picker && (
            <Picker
              x={picker.x}
              y={picker.y}
              docs={docs}
              onClose={() => setPicker(null)}
              onPick={(id) => addNode(id, picker.at, picker.from)}
              onNew={(kind) => {
                const d = newRequest(kind);
                addDocs([d]);
                addNode(d.id, picker.at, picker.from);
              }}
              onCurl={(text) => {
                const d = docFromCurl(text);
                if (!d) return 'That doesn’t look like a curl command. Copy it from DevTools → Copy as cURL.';
                addDocs([d]);
                addNode(d.id, picker.at, picker.from);
                toast(`Imported ${d.name}`);
                return null;
              }}
            />
          )}
        </div>

        <div className={`timeline ${drawerOpen ? 'open' : ''}`}>
          <button className="timeline-head" onClick={() => setDrawerOpen(!drawerOpen)}>
            <Icon name={drawerOpen ? 'chevdown' : 'chevron'} size={14} />
            <strong>Run</strong>
            {order.length > 0 && (
              <span className="hint">
                {order.filter((id) => steps[id]?.state === 'done').length}/{order.length} steps ok
              </span>
            )}
            {running && <i className="spinner" />}
            {runError && <span className="field-error">{runError}</span>}
          </button>
          {drawerOpen && (
            <div className="timeline-body">
              <ul className="tl-list">
                {order.length === 0 && <li className="hint">Run the flow to see each step here.</li>}
                {order.map((id, i) => {
                  const s = steps[id];
                  const doc = docs.find((d) => d.id === flow.nodes.find((n) => n.id === id)?.docId);
                  return (
                    <li key={id} className={focusStep === id ? 'on' : ''} onClick={() => (setFocusStep(id), setSel({ kind: 'node', id }))}>
                      <span className={`tl-dot ${s?.state}`} />
                      <span className="muted">{i + 1}</span>
                      <span className="grow ellipsis">{doc?.name ?? 'step'}</span>
                      {s?.result ? (
                        <span className={`status ${statusClass(s.result.status)}`}>{s.result.status ?? 'ERR'}</span>
                      ) : (
                        <span className="hint">{s?.state}</span>
                      )}
                      {s?.result && <span className="hint">{s.result.timeMs} ms</span>}
                    </li>
                  );
                })}
              </ul>
              <div className="tl-detail">
                {focused?.error && !focused.result && <div className="error-box">{focused.error}</div>}
                {focused && Object.keys(focused.inputs ?? {}).length > 0 && (
                  <div className="tl-inputs">
                    {Object.entries(focused.inputs).map(([k, v]) => (
                      <span key={k} className="pill dim" title={v}>
                        {k} = {v.slice(0, 28)}
                      </span>
                    ))}
                  </div>
                )}
                {focused?.result ? <ResponseView r={focused.result} /> : !focused?.error && <p className="hint pad">Select a step to see its request and response.</p>}
              </div>
            </div>
          )}
        </div>
      </div>

      <aside className="inspector">
        {selNode ? (
          <NodeInspector
            flow={flow}
            node={selNode}
            doc={docs.find((d) => d.id === selNode.docId)}
            step={steps[selNode.id]}
            sessions={sessions}
            commit={commit}
            updateDoc={updateDoc}
            openDoc={openDoc}
            runStep={() => run(selNode.id)}
            running={running}
            remove={() => removeIds([selNode.id], [])}
            duplicate={() => duplicate(selNode.id)}
          />
        ) : selEdge ? (
          <EdgeInspector flow={flow} edge={selEdge} docs={docs} steps={steps} commit={commit} remove={() => removeIds([], [selEdge.id])} />
        ) : (
          <div className="insp-body">
            <div className="insp-title">
              <Icon name="flow" size={15} />
              <strong>How flows work</strong>
            </div>
            <ol className="howto">
              <li>
                <strong>Add requests</strong>: drag from the sidebar, double-click the canvas, or paste a cURL.
              </li>
              <li>
                <strong>Add outputs</strong>: select a step, run it, and click a value in its response.
              </li>
              <li>
                <strong>Wire</strong>: drag from an output dot to the next request, then choose where the value goes.
              </li>
              <li>
                <strong>Run</strong> the flow. Values are re-extracted every time.
              </li>
            </ol>
            <h4>Templates</h4>
            {FLOW_TEMPLATES.map((t) => (
              <button key={t.id} className="tpl" onClick={() => applyTemplate(t.id)}>
                <strong>{t.title}</strong>
                <span>{t.blurb}</span>
              </button>
            ))}
            <h4>Shortcuts</h4>
            <div className="keys">
              <span>
                <kbd>⌘↵</kbd> run
              </span>
              <span>
                <kbd>⌫</kbd> delete
              </span>
              <span>
                <kbd>⌘D</kbd> duplicate
              </span>
              <span>
                <kbd>⌘Z</kbd> undo
              </span>
            </div>
          </div>
        )}
      </aside>
    </div>
  );
}

export function FlowView(props: Props) {
  return (
    <ReactFlowProvider key={props.flow.id}>
      <Canvas {...props} />
    </ReactFlowProvider>
  );
}
