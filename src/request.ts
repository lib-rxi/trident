import { autoHeaders } from './headers';
import type { KV, MarkerCfg, ReqDoc } from './types';

export const MARKER_RE = /§([^§\n]+)§/g;

/** URL-encodes text but leaves §markers§ intact (the engine encodes payloads). */
export function encodeKeepMarkers(s: string): string {
  return s
    .split(/(§[^§\n]+§)/)
    .map((p) => (p.startsWith('§') && p.endsWith('§') && p.length > 2 ? p : encodeURIComponent(p)))
    .join('');
}

function kvString(rows: KV[]): string {
  return rows
    .filter((r) => r.enabled && r.key)
    .map((r) => `${encodeKeepMarkers(r.key)}=${encodeKeepMarkers(r.value)}`)
    .join('&');
}

export function fullUrl(doc: ReqDoc): string {
  const q = kvString(doc.params);
  if (!q) return doc.url;
  return doc.url + (doc.url.includes('?') ? '&' : '?') + q;
}

export function buildBody(doc: ReqDoc): string | null {
  switch (doc.bodyKind) {
    case 'none':
      return null;
    case 'form':
      return kvString(doc.form);
    case 'graphql': {
      // Built by hand rather than JSON.stringify so unquoted markers in
      // variables (e.g. "limit": §n§) survive.
      const vars = doc.gql.variables.trim() || '{}';
      const op = doc.gql.operationName.trim();
      return `{"query":${JSON.stringify(doc.gql.query)},"variables":${vars}${op ? `,"operationName":${JSON.stringify(op)}` : ''}}`;
    }
    default:
      return doc.body;
  }
}

export function finalHeaders(doc: ReqDoc): { key: string; value: string }[] {
  const user = doc.headers.filter((h) => h.enabled && h.key.trim());
  const userKeys = new Set(user.map((h) => h.key.trim().toLowerCase()));
  const auto = autoHeaders(doc).filter((h) => !userKeys.has(h.key.toLowerCase()));
  return [...auto, ...user.map((h) => ({ key: h.key.trim(), value: h.value }))];
}

export function buildTemplate(doc: ReqDoc) {
  return { method: doc.method, url: fullUrl(doc), headers: finalHeaders(doc), body: buildBody(doc) };
}

/** Marker names in the order they first appear in the request. */
export function usedMarkers(doc: ReqDoc): string[] {
  const t = buildTemplate(doc);
  const text = [t.url, ...t.headers.flatMap((h) => [h.key, h.value]), t.body ?? ''].join('\n');
  const seen: string[] = [];
  for (const m of text.matchAll(MARKER_RE)) if (!seen.includes(m[1])) seen.push(m[1]);
  return seen;
}

export function parseValues(text: string): string[] {
  return text.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.length > 0);
}

export function nextMarkerName(existing: string[]): string {
  let i = 1;
  while (existing.includes(`p${i}`)) i++;
  return `p${i}`;
}

export const emptyMarker = (def = ''): MarkerCfg => ({ values: '', default: def, encoding: 'auto' });

export function totalRequests(doc: ReqDoc, maxRequests: number): number {
  const names = usedMarkers(doc);
  if (!names.length) return 1;
  const lens = names.map((n) => parseValues(doc.markers[n]?.values ?? '').length);
  let n: number;
  switch (doc.mode) {
    case 'sniper': n = lens.reduce((a, b) => a + b, 0); break;
    case 'batteringRam': n = lens[0]; break;
    case 'pitchfork': n = Math.min(...lens); break;
    case 'clusterbomb': n = lens.reduce((a, b) => a * b, 1); break;
  }
  return maxRequests > 0 ? Math.min(n, maxRequests) : n;
}
