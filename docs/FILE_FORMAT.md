# Trident file format (`*.trident.json`)

A Trident file holds one **request**, one **flow** or one **collection**. It is plain JSON, made to be written and edited by hand or by an AI tool, and opened in Trident with **Open file…** (⌘O), or by double‑clicking the file (in a built app).

- JSON Schema: [`schema/trident.schema.json`](../schema/trident.schema.json). Put `"$schema"` at the top for editor completion and validation.
- Things refer to each other by readable names (a step's `id`, an output's `name`), never internal ids. Opening a file always creates new copies, so it's safe to open the same file twice.
- **Sessions are never written**: they hold tokens and passwords. A request or flow can name one with `"session": "alice"`; on open, Trident links the session of that name if you have one.
- Everything except the fields marked required has a sensible default; leave out what you don't need.

## Request

```json
{
  "$schema": "https://raw.githubusercontent.com/lib-rxi/trident/main/schema/trident.schema.json",
  "trident": 1,
  "kind": "request",
  "request": {
    "name": "Get order",
    "method": "GET",
    "url": "http://localhost:8080/orders/§id§",
    "headers": { "Accept": "application/json" },
    "markers": { "id": { "values": ["1", "2", "100", "-1"], "default": "1" } },
    "session": "alice"
  }
}
```

| Field | Notes |
|---|---|
| `url` (required) | May use `{{variables}}` and `§marker§` fuzz points. |
| `method` | `GET` (default), `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`. |
| `params`, `headers` | Object `{ "name": "value" }`, or a list `[{ "key", "value", "enabled" }]` for duplicates/disabled rows. |
| `body` | `{ "kind": "json" \| "xml" \| "text", "text": "…" }`, `{ "kind": "form", "fields": {…} }` or `{ "kind": "graphql", "query": "…", "variables": {…}, "operationName": "…" }`. |
| `markers` | `name → { values: [...], default, encoding }`. `encoding`: `auto`, `none`, `url`, `json`, `base64`. |
| `mode` | `sniper` (default), `batteringRam`, `pitchfork`, `clusterbomb`. |
| `session`, `fuzzSessions` | Session names. |

## Flow

Steps run in dependency order. A **wire** takes a named **output** of one step and puts it into another.

```json
{
  "trident": 1,
  "kind": "flow",
  "flow": {
    "name": "Login then create order",
    "steps": [
      {
        "id": "login",
        "request": {
          "name": "Login",
          "method": "POST",
          "url": "http://localhost:8080/auth/login",
          "body": { "kind": "json", "text": "{\"username\":\"alice\",\"password\":\"{{password}}\"}" }
        },
        "outputs": [{ "name": "token", "from": "json", "path": "data.token" }]
      },
      {
        "id": "create",
        "request": {
          "name": "Create order",
          "method": "POST",
          "url": "http://localhost:8080/orders",
          "headers": { "Authorization": "Bearer {{token}}" },
          "body": { "kind": "json", "text": "{\"item\":\"Widget\",\"total\":5}" }
        }
      }
    ],
    "wires": [{ "from": "login", "output": "token", "to": "create" }]
  }
}
```

- **Step** `id` (required, unique), `request` (required), `outputs`, `disabled`, `x`/`y` (canvas position; auto‑laid out if any step lacks one).
- **Output** `name` (required), `from`: `json` (default, `path` like `data.items.0.id`), `header`, `cookie`, `regex` (first capture group), `status`.
- **Wire** `from`, `output`, `to` (required). By default it fills `{{<output>}}` in the target request. Use `into` to put it elsewhere: `{ "kind": "header", "name": "Authorization" }`, `query`, `gqlVar`, `jsonBody` (JSON path in the body), or `var` with a different name. Optional `prefix`, `suffix` (e.g. `"Bearer "`) and `encoding` (`url`, `base64`).

## Collection

```json
{
  "trident": 1,
  "kind": "collection",
  "collection": {
    "name": "Orders API",
    "vars": { "base": "http://localhost:8080" },
    "sessions": ["alice", "bob"],
    "stopOnFail": false,
    "items": [
      { "request": { "name": "Health", "url": "{{base}}/health" }, "checks": [{ "kind": "status", "value": "200" }] },
      { "flow": { "name": "Login", "steps": [ … ] }, "enabled": false }
    ]
  }
}
```

- `items`: each has a `request` or a `flow` (same shapes as above), plus optional `enabled` and `checks`.
- **Check** `kind`: `status` (`"200"`), `statusClass` (`"2xx"`), `bodyContains`, `bodyNotContains`, `jsonEquals` (with `path`), `jsonExists` (with `path`), `maxTime` (ms).
- `sessions`: session names to run every item as; empty means each item's own session.

## Saving and opening in Trident

- **Export**: the ⤓ button on a request, in the flow toolbar, and on a collection writes a `.trident.json` file.
- **Open**: **Open file…** in the sidebar (⌘O) reads any of the three kinds. A request opens as a draft; a flow or collection is added to your workspace as saved. Unknown session names are reported and left unset.
