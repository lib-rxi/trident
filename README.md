# Trident

An Intruder-style fuzzer for REST and GraphQL APIs, with a Bruno-like request editor.
It's a desktop app: a Rust engine (Tauri 2 + reqwest + tokio) with a React UI.

> Only fuzz systems you own or are authorized to test.

## Features

- **Request editor**: method, URL, query params, headers and body (JSON, GraphQL, form, XML or text). Requests are saved locally in the sidebar.
- **GraphQL**: fetches the schema by introspection, using your headers so auth works. You get autocomplete in the query editor, an SDL view, and a field list. Click a field to generate a full operation with a variables skeleton, at a depth you choose.
- **Auto headers**: User-Agent presets (Chrome, Firefox, Safari, mobile, curl, OkHttp, custom), Accept, Accept-Language, Accept-Encoding, and a Content-Type matched to the body type. Optionally adds browser fetch headers (Origin, Referer, `sec-ch-ua*`, `sec-fetch-*`). Any header you set yourself overrides the auto one.
- **Fuzz variables**: select text anywhere (URL, param, header name or value, body, GraphQL query or variables) and press **Mark §** or `⌘/Ctrl ⇧ M`. You can also type `§name§` directly.
  - Each variable has a default value, an encoding (auto by location, raw, URL, JSON-escape, base64) and its own payload list.
  - Payloads come from a text area (one per line), a wordlist file, built-in lists, or a number-range generator.
- **Attack modes**: Sniper, Battering ram, Pitchfork and Cluster bomb. The request count is shown before you start.
- **Throttle** (Settings, `⌘/Ctrl ,`): concurrency, a global delay between requests, random jitter, timeout, a cap on requests per run, and automatic back-off on 429 (honours `Retry-After`). Also covers the proxy (Burp/ZAP), redirects and invalid TLS.
- **Results summary**: live progress and req/s, status-code breakdown, length clusters with unique-length rows highlighted as anomalies, and min/avg/p95/max timing. Results go in a sortable, filterable table. Click a row to see the full request and response. Copy the results as CSV.

## Shortcuts

| Keys | Action |
|---|---|
| `⌘/Ctrl ⇧ M` | Mark the selection as a fuzz variable |
| `⌘/Ctrl ↵` | Send once (defaults) |
| `⌘/Ctrl ⇧ ↵` | Start fuzzing |
| `⌘/Ctrl ,` | Settings |

## Develop

Requirements: Rust (stable), Node 18+, and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS.

```bash
npm install
npm run tauri dev      # run the app
npm run tauri build    # build a release bundle
cd src-tauri && cargo test
```

## Layout

```
src-tauri/src/engine.rs   payload generation, §marker§ substitution, throttle, HTTP
src-tauri/src/lib.rs      Tauri commands: start_fuzz, stop_fuzz, send_once
src/App.tsx               main layout and state
src/components/           editor, GraphQL panel, fuzz panel, results, settings
src/headers.ts            auto header / UA presets
src/graphql.ts            introspection + operation generator
```

## License

MIT
