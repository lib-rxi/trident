<p align="center">
  <img src="assets/logo/trident-logo-dark.png" width="96" alt="Trident logo" />
</p>

<h1 align="center">Trident</h1>

<p align="center">
  A desktop API fuzzer for REST and GraphQL: mark any part of a request, feed it payloads, send it as several identities, and read the results at a glance.
</p>

<p align="center">
  <img alt="Rust" src="https://img.shields.io/badge/engine-Rust-dea584">
  <img alt="Tauri 2" src="https://img.shields.io/badge/app-Tauri%202-24c8db">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue">
  <img alt="Platforms" src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey">
</p>

<p align="center">
  <img src="docs/screenshot.png" alt="Trident main window" width="900" />
</p>

> **Authorized use only.** Trident sends real traffic. Only point it at systems you own or have written permission to test (your own apps, a pentest engagement, or a bug-bounty programme whose rules allow automated testing). See [SECURITY.md](SECURITY.md).

## Why

Intercepting proxies are great for watching traffic, and CLI fuzzers are great for speed. Trident sits between them. It gives you a proper request editor for REST and GraphQL with Intruder-style payload positions, plus built-in support for testing the same requests as several users. That last part is how most access-control bugs (IDOR, BOLA, privilege escalation) get found.

## Features

**Request editor**
- REST and GraphQL in one place: method, URL, query params, headers, and JSON, GraphQL, form, XML or raw bodies.
- **GraphQL schema tools:** introspect the endpoint (using your auth), get autocomplete, browse the SDL, and click any query or mutation to generate a full operation with a variables skeleton.
- **Realistic headers:** pick a client (Chrome, Firefox, Safari, mobile, curl, OkHttp) and Trident adds a matching `User-Agent`, `Accept*` and `Content-Type`. Optionally it adds browser fetch headers too (`Origin`, `Referer`, `sec-ch-ua*`, `sec-fetch-*`).

**Fuzzing**
- Select any text in the URL, a param, a header or the body and press **Mark** (⌘⇧M) to turn it into a `§variable§`.
- Four attack modes: **Sniper**, **Battering ram**, **Pitchfork** and **Cluster bomb**.
- Payloads come from a text box, a wordlist file, built-in lists (SQLi, XSS, path traversal, integer edges, type confusion…) or a number-range generator.
- Encoding is chosen by location (URL-encode in the URL, JSON-escape in JSON bodies), or set it to raw, URL, JSON or Base64 per variable.

**Sessions and authorization testing**
- Sessions are named identities. Each one has a token type: **Bearer** (with a JWT decoder showing claims and expiry), **Cookie**, **API key** (header or query), **Basic** or **Custom** headers.
- Paste a JWT, an `Authorization:`, `Cookie:` or `Set-Cookie:` line, or a whole DevTools "Copy as cURL", and the session fills itself in.
- `{{variables}}` per session (e.g. `{{userId}}`) work anywhere in a request.
- **Run as:** send every payload once per session, anonymous included. A status-by-session table shows where a low-privilege user gets the same answer as an admin.
- **To session:** pull a token, header or Set-Cookie out of any response (e.g. a login call) straight into a session.

**Flows: chain requests visually**
- A canvas where requests are nodes and wires carry values from one response into the next request. Typical uses: log in, then call the API; create an object as alice, then read it as bob.
- **Outputs** come from a JSON path, a header, a cookie, a regex or the status code. Run a step and click any value in its response to turn it into an output.
- **Wires** put a value into a `{{variable}}`, a header, a query param, a GraphQL variable (numbers stay numbers) or a JSON body field. They can add a prefix or suffix (`Bearer `) and URL or Base64 encoding.
- REST and GraphQL mix freely. A GraphQL `errors` response counts as a failed step.
- Add steps by dragging requests from the sidebar, double-clicking the canvas, dragging a wire into empty space, or pasting a cURL. Remove them with Delete, and undo or redo with ⌘Z / ⇧⌘Z.
- **Run flow** or **Run step**, with live status on each node, the values shown on each wire, and a run timeline with the full request and response for every step.
- Templates: *Login → use token*, *IDOR check*, *REST login → GraphQL query*.

**Collections: save and re-run**
- Everything you save lives in a collection (there's always a **Default** one), holding both requests and flows. New requests and flows are drafts until you save them (⌘S), and quitting with unsaved work asks first.
- Requests, flows and collections can be exported to and opened from portable `*.trident.json` files (⇧⌘E / ⌘O), easy to write by hand or with an AI tool. See [docs/FILE_FORMAT.md](docs/FILE_FORMAT.md) and the [JSON Schema](schema/trident.schema.json).
- Each flow step has its own copy of its request, saved with the flow.
- **Run collection**, run a ticked selection, or run a single item. Drag to reorder, and switch items off to skip them.
- **Run as** several sessions (anonymous included) to sweep a whole API for authorization bugs.
- Collection `{{variables}}` (e.g. `{{baseUrl}}`) and a **stop on first failure** option.
- **Checks** per request: status is or is in (`2xx`), body contains or doesn't contain, JSON path equals or exists, faster than N ms. A flow passes when every step succeeds.
- A run report with pass/fail per item and session. Expand any row for its checks and the full response, step by step for flows.

**Console: monitoring and logs**
- A live log of every request Trident sends: one-off sends, fuzz runs, flow steps and collection runs. Open it with ⌘J.
- A monitoring strip with req/s, p50/p95 latency, error rate and status mix.
- Fuzz runs collapse into one live row. Flow runs are groups showing each step and the values passed between them.
- Click an entry for its summary, timing (TTFB vs download), response, exact request and cURL. Replay it or copy it.
- **Open** jumps back to where the entry came from: the request editor with that response, the flow canvas with that run, the collection report or the fuzz results.

<p align="center"><img src="docs/images/console.png" alt="Trident console" width="900" /></p>

**Throttling and results**
- Set concurrency, a global delay between requests, random jitter, timeouts and a cap on requests per run. It backs off automatically on `429` (honouring `Retry-After`) and can route through a proxy (Burp, ZAP, mitmproxy).
- **Live summary:** progress and req/s, status-code breakdown, response-length clusters with unique lengths flagged, and min/avg/p95/max timing.
- Results go in a sortable, filterable table with a full request and response view for each row. Copy them as CSV.

## Install

Prebuilt binaries aren't published yet, so build from source. It takes a few minutes the first time.

**Requirements**
- [Rust](https://rustup.rs) (stable)
- [Node.js](https://nodejs.org) 18 or newer
- The [Tauri system dependencies](https://tauri.app/start/prerequisites/) for your OS (Xcode Command Line Tools on macOS, WebView2 on Windows, `webkit2gtk` on Linux)

```bash
git clone https://github.com/lib-rxi/trident.git
cd trident
npm install
```

Run it in development mode:

```bash
npm run tauri dev
```

Build an installable app (`.dmg`/`.app`, `.msi`/`.exe`, `.deb`/`.AppImage`):

```bash
npm run tauri build
```

The bundle ends up in `src-tauri/target/release/bundle/`. On macOS the build is unsigned, so right-click → **Open** the first time.

## Quick start

1. **Make a request.** Click **+** next to *Collections* in the sidebar, enter the URL and press **Send** (⌘↵) to check it works.
2. **Mark what to fuzz.** Select part of the URL, a header value or the body and press **Mark** (⌘⇧M). It becomes `§p1§`.
3. **Add payloads.** Open the **Fuzz** tab, choose a mode, and paste values, load a wordlist or add a built-in list.
4. **(Optional) Add identities.** Create sessions under *Sessions*, then pick them under **Run as** in the Fuzz tab.
5. **Set the pace.** Open ⚙ Settings (⌘,) and choose concurrency and delay that the target and its rules allow.
6. **Fuzz.** Press **Fuzz** (⌘⇧↵). Click status chips or length clusters to filter, and click a row to inspect it.

There's a full walkthrough with examples in [docs/USAGE.md](docs/USAGE.md).

## Keyboard shortcuts

| Keys | Action |
|---|---|
| ⌘/Ctrl ⇧ M | Mark selection as a fuzz variable |
| ⌘/Ctrl ↵ | Send once |
| ⌘/Ctrl ⇧ ↵ | Start fuzzing |
| ⌘/Ctrl B | Collapse / expand sidebar |
| ⌘/Ctrl J | Open / close the console |
| ⌘/Ctrl , | Settings |
| ⌘/Ctrl S | Save the open request or flow |

## Project layout

```
src-tauri/src/engine.rs   Rust engine: payload generation, §marker§ substitution,
                          sessions, throttling, HTTP (reqwest + tokio)
src-tauri/src/console.rs  console log: bounded history of requests, runs and logs
src-tauri/src/lib.rs      Tauri commands: start_fuzz, stop_fuzz, send_once, console_*
src/                      React + TypeScript UI
  components/             editor, GraphQL, fuzz, sessions, results, settings
  sessions.ts             token types, JWT decode, paste detection
  graphql.ts              introspection and operation generator
  headers.ts              client presets and auto headers
docs/USAGE.md             detailed usage guide
```

Run the engine tests with:

```bash
cd src-tauri && cargo test
```

## Data and privacy

Trident has no telemetry and no accounts. Requests, sessions (including tokens) and settings are stored only in the app's local storage on your machine. Traffic goes straight from the app to the target, or through the proxy you configure.

## Contributing

Issues and pull requests are welcome. Please keep changes focused, run `npm run build` and `cargo test` before opening a PR, and never include real credentials or target data in issues.

## License

[MIT](LICENSE) © lib-rxi
