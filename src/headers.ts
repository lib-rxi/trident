import type { ReqDoc } from './types';

interface UaPreset {
  label: string;
  ua: string;
  ch?: { brands: string; platform: string; mobile: boolean };
}

const CHROME_BRANDS = '"Google Chrome";v="143", "Chromium";v="143", "Not A(Brand";v="24"';

export const UA_PRESETS: Record<string, UaPreset> = {
  chromeMac: {
    label: 'Chrome · macOS',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
    ch: { brands: CHROME_BRANDS, platform: '"macOS"', mobile: false },
  },
  chromeWin: {
    label: 'Chrome · Windows',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
    ch: { brands: CHROME_BRANDS, platform: '"Windows"', mobile: false },
  },
  chromeAndroid: {
    label: 'Chrome · Android',
    ua: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
    ch: { brands: CHROME_BRANDS, platform: '"Android"', mobile: true },
  },
  firefoxMac: {
    label: 'Firefox · macOS',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0',
  },
  safariMac: {
    label: 'Safari · macOS',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15',
  },
  safariIos: {
    label: 'Safari · iPhone',
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1',
  },
  curl: { label: 'curl', ua: 'curl/8.7.1' },
  okhttp: { label: 'OkHttp (Android app)', ua: 'okhttp/4.12.0' },
  custom: { label: 'Custom…', ua: '' },
};

export interface AutoHeader {
  key: string;
  value: string;
  why: string;
}

const CONTENT_TYPES: Record<string, string> = {
  json: 'application/json',
  graphql: 'application/json',
  form: 'application/x-www-form-urlencoded',
  xml: 'application/xml',
  text: 'text/plain;charset=UTF-8',
};

function originOf(url: string): string | null {
  try {
    const u = new URL(url.replace(/§[^§]*§/g, 'x'));
    return u.origin;
  } catch {
    return null;
  }
}

/** Headers a real client would send for this request. User headers with the same name win. */
export function autoHeaders(doc: ReqDoc): AutoHeader[] {
  const a = doc.auto;
  if (!a.enabled) return [];
  const preset = UA_PRESETS[a.uaPreset] ?? UA_PRESETS.chromeMac;
  const ua = a.uaPreset === 'custom' ? a.customUa : preset.ua;
  const isApi = doc.bodyKind === 'json' || doc.bodyKind === 'graphql' || doc.bodyKind === 'none';
  const out: AutoHeader[] = [];
  if (ua) out.push({ key: 'User-Agent', value: ua, why: preset.label });
  out.push({
    key: 'Accept',
    value: isApi ? 'application/json, text/plain, */*' : '*/*',
    why: 'by body type',
  });
  out.push({ key: 'Accept-Language', value: 'en-US,en;q=0.9', why: 'browser default' });
  out.push({ key: 'Accept-Encoding', value: 'gzip, deflate, br', why: 'decoded automatically' });
  const ct = CONTENT_TYPES[doc.bodyKind];
  if (ct) out.push({ key: 'Content-Type', value: ct, why: `${doc.bodyKind} body` });
  if (a.browserLike) {
    const origin = originOf(doc.url);
    if (origin) {
      out.push({ key: 'Origin', value: origin, why: 'same-origin fetch' });
      out.push({ key: 'Referer', value: origin + '/', why: 'same-origin fetch' });
    }
    if (preset.ch && a.uaPreset !== 'custom') {
      out.push({ key: 'sec-ch-ua', value: preset.ch.brands, why: 'client hints' });
      out.push({ key: 'sec-ch-ua-mobile', value: preset.ch.mobile ? '?1' : '?0', why: 'client hints' });
      out.push({ key: 'sec-ch-ua-platform', value: preset.ch.platform, why: 'client hints' });
    }
    out.push({ key: 'Sec-Fetch-Dest', value: 'empty', why: 'fetch() call' });
    out.push({ key: 'Sec-Fetch-Mode', value: 'cors', why: 'fetch() call' });
    out.push({ key: 'Sec-Fetch-Site', value: 'same-origin', why: 'fetch() call' });
  }
  return out;
}
