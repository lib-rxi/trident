# Trident mock API

A small JWT-protected API to try flows against. No dependencies.

```bash
docker compose up --build        # or: node server.js
```

Serves on `http://localhost:8080`. Spec: [openapi.json](openapi.json), also at `GET /openapi.json`.

| User  | Password  | Role  | Orders   |
|-------|-----------|-------|----------|
| alice | secret123 | admin | 101, 102 |
| bob   | hunter2   | user  | 201      |
| carol | password  | user  | 301      |

Login (`POST /auth/login`, `username` or `email` + `password`) returns
`data.token` (HS256 JWT, 15 min), `data.refreshToken`, and `data.user` (with `data.user.id`, `data.user.lastOrderId`).
Protected routes want `Authorization: Bearer <token>`; errors are `{"error":{"code","message"}}` with 401 / 403 / 404 / 422.

`GET /legacy/orders/{id}` is deliberately broken: it never checks who owns the order. `/orders/{id}` does. `POST /reset` drops created orders.

## Flows to try

1. **Login → me**: `POST /auth/login` (alice) → output `token` = JSON path `data.token` → wire into `GET /me` as header `Authorization`, prefix `Bearer `.
2. **Role check**: same, but log in as bob and call `GET /users` or `/admin/stats` → expect 403.
3. **IDOR**: alice creates an order (`POST /orders`, output `orderId` = `data.id`); bob logs in; read it as bob from `/orders/{{orderId}}` (403) and from `/legacy/orders/{{orderId}}` (200 — the bug).
4. **Refresh**: login → output `refreshToken` → `POST /auth/refresh` with it in the JSON body → use the new `data.token`.

Ready-made cURL commands for "Paste cURL" are in [requests.curl](requests.curl).
