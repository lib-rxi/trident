# Using Trident

This guide walks through the main workflows. For installation, see the [README](../README.md).

> Only test systems you own or are authorized to test, and respect any rate limits or rules of engagement.

---

## 1. Requests

Every request in the sidebar is saved automatically.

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

Sessions hold the credentials a request is sent with. Open **Sessions** in the sidebar and click **+**.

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

- **Per request:** choose a session in the menu at the top right of the request. Send and fuzzing use it.
- **Run as several:** in the Fuzz tab under **Run as**, select sessions (and **anonymous**). Every payload is sent once per selected session, side by side.

### Grabbing tokens from responses

On any response, click **To session**:

- **JSON body path**, e.g. `data.login.accessToken` or `items[0].token`, into the session's token or a `var:name`.
- **Response header**, e.g. `x-auth-token`.
- **Set-Cookie**: merges the cookies into the session.

A typical flow is to send your login request, click **To session**, then fuzz as that user.

---

## 5. Authorization testing recipe (IDOR / BOLA)

1. Create two sessions, **alice** and **bob**, by pasting each user's token.
2. Request an object that belongs to alice, e.g. `GET /api/orders/§id§`.
3. Set `§id§` to a range of IDs around alice's own (Number range).
4. In **Run as**, select **alice**, **bob** and **anonymous**.
5. Fuzz, then read the **Status by session** table:
   - bob or anonymous getting `200` where alice does is worth a closer look.
   - Filter on bob's rows and sort by **Length** to find responses that contain real data.

---

## 6. Throttling and network (Settings, ⌘,)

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

## 7. Reading results

- **Status codes:** click a chip to filter. The colour bar shows the mix.
- **Response length:** the most common lengths are listed, and lengths seen only once are flagged in amber. Those are usually the interesting responses.
- **Timing:** min, avg, p95 and max. Unusually slow responses can point to time-based injection.
- **Status by session:** appears when you fuzz as several sessions.
- **Table:** sort by any column, filter by payload or body text, and click a row for the full request and response. **Copy CSV** exports what is shown.

---

## 8. Where data lives

Everything (requests, sessions and their tokens, settings) is kept in the app's local storage on your machine. Nothing is sent anywhere except the requests you fire. To wipe it, delete the app's data directory or remove the sessions in the UI.
