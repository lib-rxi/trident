import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useEffect, useRef, useState } from 'react';
import type { FuzzResult, ReqDoc } from './types';

/** Where an entry came from; the Rust side hands it back untouched. */
export type ConsoleSource =
  | { kind: 'request'; label: string; docId: string; snapshot: ReqDoc }
  | { kind: 'schema'; label: string; docId: string }
  | { kind: 'fuzz'; label: string; docId: string; runId: string }
  | { kind: 'flow'; label: string; flowId: string; runId: string; nodeId?: string }
  | { kind: 'collection'; label: string; collectionId: string; runId: string; itemId: string; flowId?: string; nodeId?: string };

export interface GroupStats {
  total: number;
  sent: number;
  ok: number;
  clientErr: number;
  serverErr: number;
  failed: number;
  timeMs: number;
  done: boolean;
  cancelled: boolean;
  bad: boolean;
}

export interface ConsoleEntry {
  id: string;
  ts: number;
  parent: string | null;
  kind: 'request' | 'group' | 'log';
  level: 'info' | 'warn' | 'error' | null;
  label: string;
  message: string | null;
  source: ConsoleSource;
  result: FuzzResult | null;
  group: GroupStats | null;
  light: boolean;
}

const MAX = 3000;
const SPARK_SECONDS = 40;

export interface ConsoleStats {
  /** Requests finished per second, oldest first. */
  rate: number[];
  p50: number;
  p95: number;
  errRate: number;
  dist: { ok: number; c4: number; c5: number; err: number };
}

function pct(sorted: number[], p: number) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

/** Live console entries plus rolling stats. */
export function useConsole() {
  const [entries, setEntries] = useState<ConsoleEntry[]>([]);
  const [stats, setStats] = useState<ConsoleStats>({ rate: Array(SPARK_SECONDS).fill(0), p50: 0, p95: 0, errRate: 0, dist: { ok: 0, c4: 0, c5: 0, err: 0 } });
  const pending = useRef<ConsoleEntry[]>([]);
  // per-second request counts, keyed by epoch second
  const buckets = useRef(new Map<number, number>());
  const sentSeen = useRef(new Map<string, number>());
  const counts = useRef({ ok: 0, c4: 0, c5: 0, err: 0 });
  const times = useRef<number[]>([]);

  const count = (n: number) => {
    if (n <= 0) return;
    const s = Math.floor(Date.now() / 1000);
    buckets.current.set(s, (buckets.current.get(s) ?? 0) + n);
  };
  const tally = (r: FuzzResult) => {
    const c = counts.current;
    if (r.status == null) c.err++;
    else if (r.status >= 500) c.c5++;
    else if (r.status >= 400) c.c4++;
    else c.ok++;
    times.current.push(r.timeMs);
    if (times.current.length > 500) times.current.shift();
  };
  const tallyGroup = (e: ConsoleEntry) => {
    if (!e.group || e.source.kind !== 'fuzz') return; // flow steps are counted as their own requests
    const prev = sentSeen.current.get(e.id) ?? 0;
    const g = e.group;
    count(g.sent - prev);
    sentSeen.current.set(e.id, g.sent);
    // fuzz runs keep only totals, so fold their deltas into the distribution
    const key = `${e.id}:dist`;
    const last = (sentSeen.current.get(key + 'ok') ?? 0) as number;
    const c = counts.current;
    c.ok += g.ok - last;
    sentSeen.current.set(key + 'ok', g.ok);
    for (const [k, field] of [
      ['c4', 'clientErr'],
      ['c5', 'serverErr'],
      ['err', 'failed'],
    ] as const) {
      const was = sentSeen.current.get(key + k) ?? 0;
      c[k] += g[field] - was;
      sentSeen.current.set(key + k, g[field]);
    }
  };

  useEffect(() => {
    let raf = 0;
    const flush = () => {
      raf = 0;
      const batch = pending.current;
      pending.current = [];
      if (!batch.length) return;
      setEntries((all) => {
        const byId = new Map(all.map((e, i) => [e.id, i]));
        const next = all.slice();
        for (const e of batch) {
          const i = byId.get(e.id);
          if (i != null) next[i] = e;
          else {
            byId.set(e.id, next.length);
            next.push(e);
          }
        }
        return next.length > MAX ? next.slice(next.length - MAX) : next;
      });
    };
    const queue = (e: ConsoleEntry) => {
      pending.current.push(e);
      if (!raf) raf = requestAnimationFrame(flush);
    };
    invoke<ConsoleEntry[]>('console_list')
      .then((list) => {
        list.forEach((e) => (e.result ? tally(e.result) : tallyGroup(e)));
        setEntries(list);
      })
      .catch(() => {});
    const u1 = listen<ConsoleEntry>('console://entry', (e) => {
      const x = e.payload;
      if (x.kind === 'request' && x.result) {
        count(1);
        tally(x.result);
      } else tallyGroup(x);
      queue(x);
    });
    const u2 = listen<ConsoleEntry>('console://update', (e) => {
      tallyGroup(e.payload);
      queue(e.payload);
    });
    const t = setInterval(() => {
      const now = Math.floor(Date.now() / 1000);
      const rate = Array.from({ length: SPARK_SECONDS }, (_, i) => buckets.current.get(now - SPARK_SECONDS + 1 + i) ?? 0);
      for (const k of buckets.current.keys()) if (k < now - SPARK_SECONDS) buckets.current.delete(k);
      const sorted = [...times.current].sort((a, b) => a - b);
      const c = counts.current;
      const total = c.ok + c.c4 + c.c5 + c.err;
      setStats({ rate, p50: pct(sorted, 50), p95: pct(sorted, 95), errRate: total ? (c.c5 + c.err) / total : 0, dist: { ...c } });
    }, 1000);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      clearInterval(t);
      u1.then((f) => f()).catch(() => {});
      u2.then((f) => f()).catch(() => {});
    };
  }, []);

  const clear = async () => {
    await invoke('console_clear').catch(() => {});
    setEntries([]);
    buckets.current.clear();
    sentSeen.current.clear();
    counts.current = { ok: 0, c4: 0, c5: 0, err: 0 };
    times.current = [];
  };

  return { entries, stats, clear };
}

export const getEntry = (id: string) => invoke<ConsoleEntry | null>('console_get', { id });
export const getChildren = (id: string) => invoke<ConsoleEntry[]>('console_children', { id });
export const consoleLog = (source: ConsoleSource, level: 'info' | 'warn' | 'error', message: string, parent: string | null = null) =>
  invoke('console_log', { source, parent, level, message }).catch(() => {});

/** Copy-pasteable cURL for a sent request. */
export function toCurl(r: FuzzResult): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const parts = [`curl -X ${r.method} ${q(r.url)}`];
  for (const [k, v] of r.requestHeaders) parts.push(`-H ${q(`${k}: ${v}`)}`);
  if (r.requestBody != null && r.requestBody !== '') parts.push(`--data-raw ${q(r.requestBody)}`);
  return parts.join(' \\\n  ');
}
