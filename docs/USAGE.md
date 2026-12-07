# Using Trident

This guide walks through the main workflows. For installation, see the [README](../README.md).

> Only test systems you own or are authorized to test, and respect any rate limits or rules of engagement.

---

## 1. Requests

### Saving
- **New requests are drafts.** Click **+** (or **GQL**) next to *Collections*. The request shows under **Unsaved** at the top of the sidebar.
- **Save** with the save icon at the top right or ⌘S. A draft goes into the **Default** collection. To save it somewhere else, use **Save to…** next to the title, or drag it onto a collection in the sidebar.
- **Edits to a saved request** aren't kept until you save again. Until then the request has an orange dot in the sidebar and the save icon is lit. The ↺ icon throws the edits away.
- **Quitting** with unsaved drafts or edits asks first: **Save all** (drafts go to Default), **Discard**, or **Cancel**. Untouched new requests are simply dropped.
- **Copy to…** next to a saved request's title saves a copy into another collection.

- **Method and URL** are in the bar at the top. Press **Enter** in the URL or **Send** (⌘↵) to send once.
- **Params** are appended to the URL, with values URL-encoded.
- **Headers** you add here override the automatic ones.
- **Body** can be None, JSON, GraphQL, Form (urlencoded), XML or Text. Picking a body on a `GET` switches it to `POST`.

### Auto headers

Under **Headers → Auto headers**, choose a client. Trident then adds headers that match it:

| Header | Value |
|---|---|
| `User-Agent` | from the chosen client preset |
| `Accept` | `application/json, text/plain, */*` for API bodies, `*/*` otherwise |
| `Accept-Language` | `en-US,en;q=0.9` |
| `Accept-Encoding` | `gzip, deflate, br` (responses are decoded for you) |
| `Content-Type` | matches the body type |

Turn on **Browser fetch headers** to also send `Origin`, `Referer`, `sec-ch-ua*` and `sec-fetch-*`, the way a page's `fetch()` call would. `Content-Length` is always computed per request.

---

## 2. GraphQL

1. Create a request with **+ GQL**, or switch the body to **GraphQL**.
2. Click **Fetch schema** in the Query header. Trident sends an introspection query using the request's headers and session.
3. The schema panel slides in:
   - **Fields** lists queries, mutations and subscriptions. Click one to generate an operation and a variables skeleton. The **depth** setting controls how far nested objects are expanded.
   - **SDL** shows the full schema.
4. The query editor autocompletes against the schema.

Variables are JSON. Fuzz markers can go inside strings (`"id": "§id§"`) or unquoted (`"limit": §n§`).

If introspection is disabled on the server, the button changes to **Schema error** and the panel shows the server's message.

---

## 3. Fuzz variables

Select any text and press **Mark** (⌘⇧M). The selection becomes `§p1§`, and the original text becomes that variable's **default**. You can also type `§name§` by hand.

In the **Fuzz** tab each variable has:

- **Default**: used when the variable isn't being fuzzed (Sniper mode, or a single Send).
- **Encoding**:
  - *Auto*: URL-encode in the URL and form bodies, JSON-escape in JSON bodies, raw in headers.
  - *Raw*, *URL-encode*, *JSON-string escape*, *Base64*: force one.
- **Values**: one payload per line. You can also:
  - **Load wordlist…** from a file (SecLists works well).
  - **+ Built-in list** (integer edges, type confusion, special characters, SQLi/XSS probes, path traversal, roles, IP-spoof values).
  - **+ Number range** with from/to/step and optional zero padding.
  - **Dedupe** or **Clear**.

### Attack modes

| Mode | What it sends | Requests |
|---|---|---|
| **Sniper** | One variable at a time; the others keep their default | sum of list sizes |
| **Battering ram** | The same value in every variable | size of the first list |
| **Pitchfork** | Lists paired line by line (1st with 1st, 2nd with 2nd…) | size of the shortest list |
| **Cluster bomb** | Every combination | product of list sizes |

The Fuzz button shows the request count before you start. Use **Max requests per run** in Settings as a safety cap.

---

## 4. Sessions (identities)

Sessions hold the credentials a request is sent with. Open **Settings** (the gear icon, or <kbd>⌘,</kbd>), go to the **Sessions** tab and click **New session**. You can also choose **Manage sessions…** at the bottom of the session menu next to a request's title.

### Token types

| Type | Sends |
|---|---|
| **Bearer** | `Authorization: <scheme> <token>` (scheme defaults to `Bearer`) |
| **Cookie** | `Cookie: a=1; b=2` |
| **API key** | a header (e.g. `X-Api-Key`) or a query param |
| **Basic** | `Authorization: Basic base64(user:pass)` |
| **Custom** | only the extra headers you list |

Every session can also have **extra headers** (CSRF token, tenant ID…) and **variables**.

### Paste to fill

Paste any of these into **Paste anything** and press **Detect & apply**:

- a raw JWT
- `Authorization: Bearer …` or `Authorization: Basic …`
- `Cookie: …` or one or more `Set-Cookie: …` lines
- a full request from browser DevTools → *Copy as cURL*. Auth, cookies and CSRF/API-key style headers are picked out of it.

Bearer tokens that are JWTs are decoded, showing the algorithm, expiry, and claims such as `sub`, `role` and `scope`.

### Variables

Use `{{name}}` anywhere in a request: URL, headers, body or GraphQL variables. Built-ins:

- `{{token}}`: the session's token
- `{{session}}`: the session's name

Example: a session `alice` with variable `userId = 1042`, and the URL `https://api.example.test/users/{{userId}}/orders`.

### Using sessions

- **Per request:** choose a session in the menu next to the request's title. Send and fuzzing use it.
- **Run as several:** in the Fuzz tab under **Run as**, select sessions (and **anonymous**). Every payload is sent once per selected session, side by side.

### Grabbing tokens from responses

On any response, click **To session**:

- **JSON body path**, e.g. `data.login.accessToken` or `items[0].token`, into the session's token or a `var:name`.
- **Response header**, e.g. `x-auth-token`.
- **Set-Cookie**: merges the cookies into the session.

A typical flow is to send your login request, click **To session**, then fuzz as that user.

---

## 5. Flows: chaining requests

A flow is a canvas of request nodes joined by wires. A wire takes a value from one response and puts it into a later request. Click the flow icon next to *Collections* in the sidebar, then add steps or start from a template. Like requests, a new flow is an unsaved draft until you save it (⌘S, or **Save to…** in the canvas toolbar).

### Steps own their requests
Each step has **its own copy** of its request. When you add a saved request from a collection, the flow copies it. Editing a step never changes the original, and editing the original never changes the step.

- Step requests don't show in the sidebar. To turn one into a normal saved request, use **Save as request in…** in the step inspector or **Save as request** in the request editor.
- **Saving the flow saves its steps too.** Editing a step (in the inspector or the full editor) marks the flow as unsaved.
- **Move to…** in the canvas toolbar moves a saved flow to another collection.

### Adding and removing steps
- **Drag** a request from the sidebar onto the canvas. The step gets a copy of it.
- **Double-click** empty canvas, or press **Add request**, to search your requests, create a new REST or GraphQL one, or **paste a cURL** (DevTools → Copy as cURL).
- **Drag a wire into empty space** to pick the next request. It's connected automatically.
- **Remove** a step or wire by selecting it and pressing Delete, or with the trash button in the inspector. Its copy of the request goes when you save the flow.
- **Disable** a step with the switch in the inspector to skip it without removing it.
- ⌘D duplicates the selected step. ⌘Z / ⇧⌘Z undo and redo. **Auto-layout** arranges steps left to right.

### Outputs: pulling values out of a response
Select a step. Under **Outputs**, add one by hand, or press **Run step** and click any value under **Pick from last response**.

| Source | Path example | Gives |
|---|---|---|
| JSON path | `data.login.token`, `items[0].id` | the value at that path; numbers and objects keep their type |
| Header | `x-auth-token` | the response header value |
| Cookie | `session` | that cookie's value from `Set-Cookie` |
| Regex | `csrf" value="([^"]+)` | the first capture group (or the whole match) |
| Status code | (none) | e.g. `200` |

Outputs store the path, not the value, so every run extracts fresh values.

### Wires: feeding values into the next request
Drag from an output's dot (right side of a step) to the next step, then choose where the value goes in the inspector:

| Into | Effect |
|---|---|
| `{{variable}}` | fills `{{name}}` anywhere in the request: URL, headers, body |
| Header | sets the header, replacing one with the same name (add a `Bearer ` prefix with one click) |
| Query param | appends `?name=value` |
| GraphQL variable | sets `variables.name`; numbers stay numbers |
| JSON body path | sets a field such as `user.id` in a JSON body |

Each wire can add a **prefix** or **suffix** and **URL** or **Base64** encoding. **Preview** shows the exact value from the last run. A red dot on a step means it uses a `{{variable}}` that nothing provides.

### Running
- **Run flow** (⌘↵) runs every enabled step in dependency order, waiting the Settings delay between steps.
- **Run step** re-runs only the selected step, reusing the values the earlier steps last produced.
- Each step shows running, status code and time. Wires turn blue and show the value that went through. The **Run** drawer lists every step, with the inputs it received and its full request and response.
- A step fails on a network error, an HTTP status of 400 or above, or a GraphQL response with `errors`. Later steps that need its outputs report the missing input instead of sending a broken request.

---

## 6. Collections

Collections are where saved requests and flows live, and they let you re-run them together. There's always a **Default** collection, which is where Save puts new requests and flows. Click the collection icon next to *Collections* in the sidebar to make another. Click a collection's name to open its runner, or the arrow to show or hide what's in it.

### Adding items
- Each request and flow belongs to exactly one collection.
- Dragging a request or flow onto a collection in the sidebar moves it there, or saves it there if it's a draft.
- **Add** on the collection page, or dragging onto that page, copies a request in from another collection. A flow is moved in.
- Removing a row (×) deletes its request or flow, after asking, unless another row runs the same item.
- **Deleting a collection** deletes everything in it, after asking. Empty collections go without asking. Default can't be deleted, only emptied.
- Drag rows by the ⋮⋮ handle to reorder them. The switch on each row includes or skips it in **Run collection**.

### Running
- **Run collection** runs every switched-on item, top to bottom, waiting the Settings delay between items.
- Tick items and press **Run N selected**, or press ▶ on a single row.
- **Stop** ends the run after the current item.

### Run as
Under **Run as**, pick sessions (and **anonymous**). Every item then runs once per session, and the sessions replace each request's own one. With none picked, each request uses its own session. Running every endpoint as admin, user and anonymous is a quick authorization sweep.

### Variables
Collection variables work as `{{name}}` in every item, e.g. `{{baseUrl}}` in URLs. A session variable with the same name takes priority.

### Checks
Select a request in the collection to add checks. An item passes only if all of them pass.

| Check | Example |
|---|---|
| Status is | `200` |
| Status is in | `2xx`, `4xx` |
| Body contains / doesn't contain | `"ok":true`, `error` |
| JSON path equals | `data.user.role` = `admin` |
| JSON path exists | `data.token` |
| Faster than (ms) | `1000` |

Without checks, a request passes when it answers with a status below 400. A flow passes when every enabled step succeeds.

### The report
The bar at the top shows passed, failed and skipped counts and the total time. Each row of the report is one item run as one session. Click it to see its check results and the full response, or, for a flow, each step's response. The dots next to each item show its latest result per session.

---

## 7. Authorization testing recipe (IDOR / BOLA)

1. Create two sessions, **alice** and **bob**, by pasting each user's token.
2. Request an object that belongs to alice, e.g. `GET /api/orders/§id§`.
3. Set `§id§` to a range of IDs around alice's own (Number range).
4. In **Run as**, select **alice**, **bob** and **anonymous**.
5. Fuzz, then read the **Status by session** table:
   - bob or anonymous getting `200` where alice does is worth a closer look.
   - Filter on bob's rows and sort by **Length** to find responses that contain real data.

---

## 8. Throttling and network (Settings, ⌘,)

| Setting | Meaning |
|---|---|
| Concurrency | requests in flight at once |
| Delay between requests | minimum gap between request starts, shared by all workers (100 ms ≈ 10 req/s at most) |
| Random jitter | extra random 0…N ms per gap |
| Timeout | per request, including the body |
| Max requests per run | 0 = no cap |
| Body kept per response | larger bodies are truncated in the UI; the length is still exact |
| Proxy | e.g. `http://127.0.0.1:8080` to send everything through Burp or ZAP |
| Follow redirects | off shows `30x` responses as they are |
| Back off on 429 | pause every worker (`Retry-After`, or 2/4/8 s) and retry up to 3 times |
| Accept invalid TLS | for self-signed test hosts or an intercepting proxy |

Start slow, and raise the rate only as far as the target and your rules of engagement allow.

---

## 9. Reading results

- **Status codes:** click a chip to filter. The colour bar shows the mix.
- **Response length:** the most common lengths are listed, and lengths seen only once are flagged in amber. Those are usually the interesting responses.
- **Timing:** min, avg, p95 and max. Unusually slow responses can point to time-based injection.
- **Status by session:** appears when you fuzz as several sessions.
- **Table:** sort by any column, filter by payload or body text, and click a row for the full request and response. **Copy CSV** exports what is shown.

---

## 10. Console: monitoring and logs

The console is a live log of everything Trident sends, with a monitor on top. Open it with **⌘J** (Ctrl J) or the terminal icon at the top right. While it's closed, that icon shows a red count of new errors.

<img src="images/console.png" alt="The console showing requests, a collection run, a flow run and a live fuzz run" width="900" />

### What shows up

| Source | How it appears |
|---|---|
| **Send** (and GraphQL schema fetch) | one row per request, badged REST or GQL |
| **Fuzz** | one row for the whole run, with live progress (sent / total) and an error count. Individual results stay in the Fuzz results tab |
| **Flows** | one group per run. Expand it to see each step's request, the values it **used** from earlier steps, and the values it **extracted** |
| **Collections** | one row per request item, badged COLL. A failed check adds a red line saying why. Flow items appear as groups |

Each row shows the time, the status, the method and URL, where it came from, and a duration bar on a shared scale, so slow calls stand out. Requests that failed or returned a 5xx get a red left edge.

### Monitoring strip

Along the top: requests per second with a 40-second sparkline, p50 and p95 latency, the error rate (5xx and network failures), and the mix of status classes. The numbers cover everything since the console was last cleared.

### Inspecting an entry

Click a row to see its summary on the right:

- status, method, URL, time, size, the session it was sent as, and where it came from
- a timing bar split into **waiting (TTFB)** and **download**
- tabs for the **Response**, the exact **Request** that went out (after variables and session auth were applied), the response **Headers**, and a ready-to-paste **cURL**
- **Replay** (send it again exactly as it went out), **Copy cURL** and **Copy body**

For a fuzz or flow group, the summary shows how many requests were sent and the 2xx, 4xx and 5xx counts. For a flow it also lists each step; click a step to jump to it.

<img src="images/console-flow.png" alt="A flow run expanded in the console, showing each step and the token passed between them" width="900" />

### Open: back to where it came from

Every entry has an **Open** button (or press Enter, or double-click the row). It takes you to the view the entry came from, in the state it was in:

- **Request:** opens it in the request editor with that response in the Response tab. If you've since deleted the request, it's restored from the copy the console kept.
- **Flow run or step:** opens the flow canvas with that run's results on each node, and selects the step.
- **Collection item:** opens the collection and expands that item in the run report.
- **Fuzz run:** opens the request on its Fuzz results tab.

<img src="images/console-open-flow.png" alt="Open on a flow step brings up the flow canvas with the step selected and its result shown" width="900" />

Fuzz results and collection reports are kept for the latest run only. Opening an older one shows that run's view with a note that newer results replaced it.

### Filtering and keys

- Type in the filter box to match names, URLs or status codes.
- Source chips (Requests, Flows, Collections, Fuzz) and status chips (2xx, 4xx, 5xx, errors) can be combined.
- **J / K** or the arrow keys move through rows, **Enter** opens, **/** focuses the filter, **Esc** closes the console.
- Drag the top edge to resize. **Pause** freezes the list while traffic keeps being recorded. **Clear** empties it.

### Limits

The console keeps the last 3,000 entries in memory, and response bodies are cut at 1 MB. Nothing is written to disk, so the history goes away when you quit. Flow lines show the actual values passed between steps, tokens included, so keep that in mind when screen-sharing.

---

## 11. Where data lives

Everything you save (collections, requests, flows, sessions and their tokens, settings) is kept in the app's local storage on your machine. Unsaved drafts and edits live only until you quit. The first launch after the update to collections-first saving converts your old data and keeps a copy of it under `trident.backup.v1`. Nothing is sent anywhere except the requests you fire. To wipe it, delete the app's data directory or remove the sessions in the UI.
