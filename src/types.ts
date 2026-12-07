export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
export type Method = (typeof METHODS)[number];

export interface KV {
  id: string;
  key: string;
  value: string;
  enabled: boolean;
}

export type BodyKind = 'none' | 'json' | 'graphql' | 'form' | 'xml' | 'text';
export type Encoding = 'auto' | 'none' | 'url' | 'json' | 'base64';
export type Mode = 'sniper' | 'batteringRam' | 'pitchfork' | 'clusterbomb';

export interface MarkerCfg {
  /** One payload per line. */
  values: string;
  /** Value used when this marker is not being fuzzed (sniper, single send). */
  default: string;
  encoding: Encoding;
}

export interface AutoHeaders {
  enabled: boolean;
  uaPreset: string;
  customUa: string;
  /** Adds Origin/Referer, sec-ch-ua and sec-fetch-* like a real browser fetch. */
  browserLike: boolean;
}

export interface GqlBody {
  query: string;
  variables: string;
  operationName: string;
}

export interface ReqDoc {
  id: string;
  name: string;
  method: Method;
  url: string;
  params: KV[];
  headers: KV[];
  auto: AutoHeaders;
  bodyKind: BodyKind;
  body: string;
  form: KV[];
  gql: GqlBody;
  markers: Record<string, MarkerCfg>;
  mode: Mode;
  /** Session used for Send and for a fuzz run with no sessions picked. */
  sessionId: string | null;
  /** Sessions to repeat every payload under (authorization testing). */
  fuzzSessions: string[];
  /** Who keeps this request: a collection (shown in the sidebar), a flow (one of its steps) or nobody yet (a draft). */
  owner: Owner;
}

export type Owner = { kind: 'collection'; id: string } | { kind: 'flow'; id: string } | { kind: 'draft' };

export interface Settings {
  concurrency: number;
  delayMs: number;
  jitterMs: number;
  timeoutMs: number;
  maxRequests: number;
  followRedirects: boolean;
  insecureTls: boolean;
  proxy: string;
  backoffOn429: boolean;
  bodyPreviewBytes: number;
}

export interface FuzzResult {
  runId: string;
  index: number;
  payloads: Record<string, string>;
  session: string | null;
  method: string;
  url: string;
  requestHeaders: [string, string][];
  requestBody: string | null;
  status: number | null;
  length: number;
  words: number;
  lines: number;
  timeMs: number;
  ttfbMs?: number;
  contentType: string | null;
  headers: [string, string][];
  body: string;
  truncated: boolean;
  retries: number;
  error: string | null;
}

export interface FuzzDone {
  runId: string;
  sent: number;
  cancelled: boolean;
  elapsedMs: number;
  error: string | null;
}

export const DEFAULT_SETTINGS: Settings = {
  concurrency: 5,
  delayMs: 100,
  jitterMs: 0,
  timeoutMs: 15000,
  maxRequests: 0,
  followRedirects: false,
  insecureTls: false,
  proxy: '',
  backoffOn429: true,
  bodyPreviewBytes: 65536,
};

export const uid = () => Math.random().toString(36).slice(2, 10);
export const kv = (key = '', value = ''): KV => ({ id: uid(), key, value, enabled: true });

export function newDoc(name = 'New request'): ReqDoc {
  return {
    id: uid(),
    name,
    method: 'GET',
    url: 'https://httpbin.org/get?id=§id§',
    params: [],
    headers: [],
    auto: { enabled: true, uaPreset: 'chromeMac', customUa: '', browserLike: false },
    bodyKind: 'none',
    body: '{\n  \n}',
    form: [],
    gql: { query: '', variables: '{}', operationName: '' },
    markers: { id: { values: '1\n2\n3\n100\n-1\n0\n9999999999', default: '1', encoding: 'auto' } },
    mode: 'sniper',
    sessionId: null,
    fuzzSessions: [],
    owner: { kind: 'draft' },
  };
}
