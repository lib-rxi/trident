import { jsonPath } from './sessions';
import { uid, type FuzzResult, type KV } from './types';

export type CheckKind = 'status' | 'statusClass' | 'bodyContains' | 'bodyNotContains' | 'jsonEquals' | 'jsonExists' | 'maxTime';

export interface Check {
  id: string;
  kind: CheckKind;
  /** JSON path for json* checks. */
  path: string;
  value: string;
}

export interface CollectionItem {
  id: string;
  kind: 'request' | 'flow';
  refId: string;
  enabled: boolean;
  checks: Check[];
}

export interface Collection {
  id: string;
  name: string;
  items: CollectionItem[];
  /** Session ids (or NO_SESSION) to run every item as. Empty = each item's own session. */
  sessionIds: string[];
  vars: KV[];
  stopOnFail: boolean;
}

/** The collection that always exists: Save puts new requests and flows here. */
export const DEFAULT_COLLECTION_ID = 'default';
export const defaultCollection = (): Collection => ({ ...newCollection('Default'), id: DEFAULT_COLLECTION_ID });

export const newCollection = (name = 'New collection'): Collection => ({ id: uid(), name, items: [], sessionIds: [], vars: [], stopOnFail: false });

export const newItem = (kind: CollectionItem['kind'], refId: string): CollectionItem => ({ id: uid(), kind, refId, enabled: true, checks: [] });

export const CHECK_KINDS: { id: CheckKind; label: string; needsPath: boolean; placeholder: string }[] = [
  { id: 'status', label: 'Status is', needsPath: false, placeholder: '200' },
  { id: 'statusClass', label: 'Status is in', needsPath: false, placeholder: '2xx' },
  { id: 'bodyContains', label: 'Body contains', needsPath: false, placeholder: '"ok":true' },
  { id: 'bodyNotContains', label: 'Body doesn’t contain', needsPath: false, placeholder: 'error' },
  { id: 'jsonEquals', label: 'JSON path equals', needsPath: true, placeholder: 'admin' },
  { id: 'jsonExists', label: 'JSON path exists', needsPath: true, placeholder: '' },
  { id: 'maxTime', label: 'Faster than (ms)', needsPath: false, placeholder: '1000' },
];

export interface CheckResult {
  check: Check;
  ok: boolean;
  detail: string;
}

export function evalCheck(c: Check, r: FuzzResult): CheckResult {
  const v = c.value.trim();
  const res = (ok: boolean, detail: string): CheckResult => ({ check: c, ok, detail });
  switch (c.kind) {
    case 'status':
      return res(String(r.status) === v, `got ${r.status ?? 'no response'}`);
    case 'statusClass': {
      const want = v.toLowerCase().replace(/x+$/, '');
      return res(r.status != null && String(r.status).startsWith(want), `got ${r.status ?? 'no response'}`);
    }
    case 'bodyContains':
      return res(r.body.includes(c.value), r.body.includes(c.value) ? 'found' : 'not found');
    case 'bodyNotContains':
      return res(!r.body.includes(c.value), r.body.includes(c.value) ? 'found' : 'not found');
    case 'jsonEquals': {
      const got = jsonPath(r.body, c.path);
      return res(got === v, `got ${got ?? 'nothing'}`);
    }
    case 'jsonExists': {
      const got = jsonPath(r.body, c.path);
      return res(got != null, got != null ? 'present' : 'missing');
    }
    case 'maxTime':
      return res(r.timeMs <= Number(v || 0), `${r.timeMs} ms`);
  }
}

/** Default rule when an item has no checks: it answered, without an error status. */
export function evalResult(checks: Check[], r: FuzzResult | null): { ok: boolean; results: CheckResult[]; reason: string } {
  if (!r) return { ok: false, results: [], reason: 'No response' };
  if (r.error) return { ok: false, results: [], reason: r.error };
  if (!checks.length) {
    const ok = r.status != null && r.status < 400;
    return { ok, results: [], reason: ok ? '' : `HTTP ${r.status}` };
  }
  const results = checks.map((c) => evalCheck(c, r));
  const failed = results.filter((x) => !x.ok);
  return { ok: failed.length === 0, results, reason: failed.map((f) => `${CHECK_KINDS.find((k) => k.id === f.check.kind)?.label} ${f.check.value}: ${f.detail}`).join('; ') };
}

export interface FlowStepOutcome {
  nodeId: string;
  name: string;
  state: string;
  result: FuzzResult | null;
  error: string | null;
}

export interface RunRow {
  key: string;
  itemId: string;
  kind: CollectionItem['kind'];
  name: string;
  session: string;
  state: 'queued' | 'running' | 'passed' | 'failed' | 'skipped';
  result: FuzzResult | null;
  checks: CheckResult[];
  reason: string;
  steps?: FlowStepOutcome[];
  timeMs: number;
}

export interface CollectionRun {
  id: string;
  collectionId: string;
  startedAt: number;
  finishedAt: number | null;
  cancelled: boolean;
  rows: RunRow[];
}
