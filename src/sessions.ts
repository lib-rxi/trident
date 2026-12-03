import { kv, uid, type KV } from './types';

export type AuthKind = 'bearer' | 'cookie' | 'apiKey' | 'basic' | 'custom';

export interface Session {
  id: string;
  name: string;
  color: string;
  kind: AuthKind;
  /** Bearer token, or the API key value. Also exposed as {{token}}. */
  token: string;
  /** Scheme for bearer-style auth ("Bearer", "Token", "JWT"…). */
  scheme: string;
  /** API key header or query param name. */
  keyName: string;
  keyIn: 'header' | 'query';
  /** Raw Cookie header value: "a=1; b=2". */
  cookies: string;
  username: string;
  password: string;
  /** Extra headers sent with this session (any kind). */
  headers: KV[];
  /** {{name}} variables usable anywhere in a request. */
  vars: KV[];
}

export const NO_SESSION = '__none__';

export const AUTH_KINDS: { id: AuthKind; label: string; hint: string }[] = [
  { id: 'bearer', label: 'Bearer', hint: 'Authorization: Bearer <token> — JWTs, OAuth access tokens' },
  { id: 'cookie', label: 'Cookie', hint: 'Cookie: session=… — browser session cookies' },
  { id: 'apiKey', label: 'API key', hint: 'A key in a header (X-Api-Key) or query param' },
  { id: 'basic', label: 'Basic', hint: 'Authorization: Basic base64(user:pass)' },
  { id: 'custom', label: 'Custom', hint: 'Only the extra headers below' },
];

export const SESSION_COLORS = ['#a78bfa', '#22d3ee', '#f472b6', '#34d399', '#fbbf24', '#fb7185', '#60a5fa', '#c084fc'];

export function newSession(name: string, kind: AuthKind = 'bearer', index = 0): Session {
  return {
    id: uid(),
    name,
    color: SESSION_COLORS[index % SESSION_COLORS.length],
    kind,
    token: '',
    scheme: 'Bearer',
    keyName: 'X-Api-Key',
    keyIn: 'header',
    cookies: '',
    username: '',
    password: '',
    headers: [],
    vars: [],
  };
}

const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

export interface Variant {
  label: string;
  headers: { key: string; value: string }[];
  query: { key: string; value: string }[];
  vars: Record<string, string>;
}

export function toVariant(s: Session): Variant {
  const headers: Variant['headers'] = [];
  const query: Variant['query'] = [];
  switch (s.kind) {
    case 'bearer':
      if (s.token) headers.push({ key: 'Authorization', value: `${s.scheme.trim() || 'Bearer'} ${s.token.trim()}` });
      break;
    case 'cookie':
      if (s.cookies.trim()) headers.push({ key: 'Cookie', value: s.cookies.trim() });
      break;
    case 'apiKey':
      if (s.token && s.keyName.trim()) (s.keyIn === 'query' ? query : headers).push({ key: s.keyName.trim(), value: s.token.trim() });
      break;
    case 'basic':
      if (s.username || s.password) headers.push({ key: 'Authorization', value: `Basic ${b64(`${s.username}:${s.password}`)}` });
      break;
  }
  for (const h of s.headers) if (h.enabled && h.key.trim()) headers.push({ key: h.key.trim(), value: h.value });
  const vars: Record<string, string> = { token: s.token.trim(), session: s.name };
  for (const v of s.vars) if (v.enabled && v.key.trim()) vars[v.key.trim()] = v.value;
  return { label: s.name, headers, query, vars };
}

export const anonymousVariant = (): Variant => ({ label: 'anonymous', headers: [], query: [], vars: {} });

/** One-line description of what the session adds, for chips and pickers. */
export function sessionSummary(s: Session): string {
  switch (s.kind) {
    case 'bearer':
      return s.token ? `${s.scheme || 'Bearer'} ${s.token.slice(0, 10)}…` : 'no token yet';
    case 'cookie': {
      const names = s.cookies.split(';').map((c) => c.split('=')[0].trim()).filter(Boolean);
      return names.length ? `cookies: ${names.join(', ')}` : 'no cookies yet';
    }
    case 'apiKey':
      return s.token ? `${s.keyName} (${s.keyIn})` : 'no key yet';
    case 'basic':
      return s.username ? `basic ${s.username}` : 'no credentials yet';
    default:
      return `${s.headers.filter((h) => h.enabled && h.key).length} headers`;
  }
}

// ------------------------------------------------------------------ JWT

export interface JwtInfo {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  exp: number | null;
}

function b64urlDecode(s: string): string {
  const pad = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(pad);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

export function decodeJwt(token: string): JwtInfo | null {
  const parts = token.trim().replace(/^Bearer\s+/i, '').split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(b64urlDecode(parts[0]));
    const payload = JSON.parse(b64urlDecode(parts[1]));
    return { header, payload, exp: typeof payload.exp === 'number' ? payload.exp : null };
  } catch {
    return null;
  }
}

export function relTime(unixSeconds: number): string {
  const d = unixSeconds * 1000 - Date.now();
  const abs = Math.abs(d);
  const unit = abs < 3600e3 ? [60e3, 'min'] : abs < 86400e3 ? [3600e3, 'h'] : [86400e3, 'd'];
  const n = Math.round(abs / (unit[0] as number));
  return d >= 0 ? `expires in ${n} ${unit[1]}` : `expired ${n} ${unit[1]} ago`;
}

// ---------------------------------------------------------------- paste

/**
 * Turns whatever the user pastes — a raw JWT, an "Authorization:" line, a
 * Cookie header, a Set-Cookie list, or a whole curl command copied from
 * DevTools — into session fields.
 */
export function parseFeed(text: string): Partial<Session> | null {
  const t = text.trim();
  if (!t) return null;

  if (/^curl\s/i.test(t)) {
    const out: Partial<Session> = { headers: [] };
    const re = /(?:-H|--header)\s+(?:'([^']*)'|"([^"]*)")|(?:-b|--cookie)\s+(?:'([^']*)'|"([^"]*)")/g;
    const extra: KV[] = [];
    for (const m of t.matchAll(re)) {
      const h = m[1] ?? m[2];
      const c = m[3] ?? m[4];
      if (c) {
        out.cookies = c;
        out.kind ??= 'cookie';
        continue;
      }
      if (!h) continue;
      const i = h.indexOf(':');
      if (i < 0) continue;
      const key = h.slice(0, i).trim();
      const value = h.slice(i + 1).trim();
      const lk = key.toLowerCase();
      if (lk === 'authorization') {
        const [scheme, ...rest] = value.split(' ');
        if (/^basic$/i.test(scheme)) extra.push(kv(key, value));
        else {
          out.kind = 'bearer';
          out.scheme = scheme;
          out.token = rest.join(' ');
        }
      } else if (lk === 'cookie') {
        out.cookies = value;
        out.kind ??= 'cookie';
      } else if (/(api[-_]?key|x-auth|token|csrf|xsrf)/i.test(key)) {
        extra.push(kv(key, value));
      }
    }
    out.headers = extra;
    if (!out.kind) out.kind = extra.length ? 'custom' : 'bearer';
    return out;
  }

  const header = t.match(/^([\w-]+)\s*:\s*([\s\S]+)$/);
  if (header) {
    const [, key, value] = header;
    const lk = key.toLowerCase();
    if (lk === 'authorization') {
      const [scheme, ...rest] = value.trim().split(/\s+/);
      if (/^basic$/i.test(scheme)) {
        try {
          const [username, ...p] = atob(rest.join('')).split(':');
          return { kind: 'basic', username, password: p.join(':') };
        } catch {
          return null;
        }
      }
      return { kind: 'bearer', scheme, token: rest.join(' ') };
    }
    if (lk === 'cookie') return { kind: 'cookie', cookies: value.trim() };
    if (lk === 'set-cookie') return { kind: 'cookie', cookies: setCookiesToHeader(value) };
    return { kind: 'apiKey', keyName: key, keyIn: 'header', token: value.trim() };
  }

  if (decodeJwt(t)) return { kind: 'bearer', scheme: 'Bearer', token: t.replace(/^Bearer\s+/i, '') };
  if (/^[^=;\s]+=[^;]*(;\s*[^=;\s]+=[^;]*)*;?$/.test(t)) return { kind: 'cookie', cookies: t };
  return { kind: 'bearer', scheme: 'Bearer', token: t };
}

/** "a=1; Path=/; HttpOnly\nb=2; Secure" → "a=1; b=2" */
export function setCookiesToHeader(setCookie: string): string {
  return setCookie
    .split(/\n|,(?=\s*[^;=\s]+=)/)
    .map((l) => l.trim().split(';')[0])
    .filter((c) => c.includes('='))
    .join('; ');
}

export function mergeCookies(existing: string, incoming: string): string {
  const map = new Map<string, string>();
  for (const part of `${existing};${incoming}`.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return [...map].map(([k, v]) => `${k}=${v}`).join('; ');
}

/** Reads a dotted path like data.login.token or items[0].id from JSON. */
export function jsonPath(body: string, path: string): string | null {
  try {
    let cur: unknown = JSON.parse(body);
    for (const seg of path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)) {
      if (cur == null || typeof cur !== 'object') return null;
      cur = (cur as Record<string, unknown>)[seg];
    }
    if (cur == null) return null;
    return typeof cur === 'string' ? cur : JSON.stringify(cur);
  } catch {
    return null;
  }
}
