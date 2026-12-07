// Mock API for testing Trident flows: log in, get a JWT, call protected endpoints.
// No dependencies (Node 18+). Run: node server.js   or   docker compose up
"use strict";
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT || 8080);
const SECRET = process.env.JWT_SECRET || "trident-test-secret";
const TTL = Number(process.env.JWT_TTL || 900); // seconds

const USERS = [
  { id: 1, username: "alice", email: "alice@example.test", password: "secret123", name: "Alice Admin", role: "admin" },
  { id: 2, username: "bob", email: "bob@example.test", password: "hunter2", name: "Bob Builder", role: "user" },
  { id: 3, username: "carol", email: "carol@example.test", password: "password", name: "Carol Customer", role: "user" },
];
let ORDERS = [
  { id: 101, userId: 1, item: "Keyboard", total: 89.5 },
  { id: 102, userId: 1, item: "Monitor", total: 239.0 },
  { id: 201, userId: 2, item: "Hammer", total: 19.99 },
  { id: 301, userId: 3, item: "Teapot", total: 12.0 },
];
let nextOrder = 400;
const refreshTokens = new Map(); // token -> userId

// ---------------------------------------------------------------- JWT (HS256)
const b64u = (buf) => Buffer.from(buf).toString("base64url");
const sign = (payload) => {
  const head = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64u(JSON.stringify(payload));
  const sig = crypto.createHmac("sha256", SECRET).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
};
const verify = (token) => {
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) throw new Error("malformed token");
  const want = crypto.createHmac("sha256", SECRET).update(`${h}.${p}`).digest("base64url");
  if (s.length !== want.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(want))) throw new Error("bad signature");
  const header = JSON.parse(Buffer.from(h, "base64url").toString());
  if (header.alg !== "HS256") throw new Error("unsupported alg");
  const claims = JSON.parse(Buffer.from(p, "base64url").toString());
  if (claims.exp && claims.exp < Date.now() / 1000) throw new Error("token expired");
  return claims;
};
const issue = (u) => {
  const now = Math.floor(Date.now() / 1000);
  const accessToken = sign({ sub: String(u.id), name: u.name, role: u.role, iat: now, exp: now + TTL });
  const refreshToken = crypto.randomBytes(24).toString("hex");
  refreshTokens.set(refreshToken, u.id);
  return { token: accessToken, tokenType: "Bearer", expiresIn: TTL, refreshToken };
};
const publicUser = (u) => ({ id: u.id, username: u.username, email: u.email, name: u.name, role: u.role,
  lastOrderId: ORDERS.filter((o) => o.userId === u.id).map((o) => o.id).pop() ?? null });

// ---------------------------------------------------------------- helpers
const send = (res, status, body, extra = {}) => {
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS", ...extra });
  res.end(body === undefined ? "" : JSON.stringify(body, null, 2));
};
const err = (res, status, code, message) => send(res, status, { error: { code, message } });
const readBody = (req) => new Promise((resolve) => {
  let data = "";
  req.on("data", (c) => (data += c));
  req.on("end", () => {
    if (!data) return resolve({});
    if ((req.headers["content-type"] || "").includes("x-www-form-urlencoded")) return resolve(Object.fromEntries(new URLSearchParams(data)));
    try { resolve(JSON.parse(data)); } catch { resolve(null); }
  });
});
/** Returns the user for a valid Bearer token, or sends 401 and returns null. */
const auth = (req, res) => {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!m) { err(res, 401, "unauthorized", "Missing Authorization: Bearer <token>"); return null; }
  try {
    const c = verify(m[1]);
    const u = USERS.find((x) => String(x.id) === c.sub);
    if (!u) throw new Error("unknown subject");
    return u;
  } catch (e) { err(res, 401, "invalid_token", e.message); return null; }
};
const forbid = (res, why) => err(res, 403, "forbidden", why);

// ---------------------------------------------------------------- routes
const routes = [];
const route = (method, pattern, fn) => {
  const keys = [];
  const re = new RegExp("^" + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "/?$");
  routes.push({ method, re, keys, fn });
};

route("GET", "/health", (req, res) => send(res, 200, { ok: true }));
route("GET", "/openapi.json", (req, res) => {
  res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(fs.readFileSync(path.join(__dirname, "openapi.json")));
});

route("POST", "/auth/login", async (req, res) => {
  const b = await readBody(req);
  if (!b) return err(res, 400, "bad_json", "Body must be JSON");
  const who = b.username || b.email;
  const u = USERS.find((x) => x.username === who || x.email === who);
  if (!u || u.password !== b.password) return err(res, 401, "invalid_credentials", "Wrong username/email or password");
  send(res, 200, { data: { ...issue(u), user: publicUser(u) } }, { "Set-Cookie": `sid=${crypto.randomBytes(8).toString("hex")}; Path=/; HttpOnly` });
});
route("POST", "/auth/refresh", async (req, res) => {
  const b = (await readBody(req)) || {};
  const id = refreshTokens.get(b.refreshToken);
  if (!id) return err(res, 401, "invalid_refresh_token", "Unknown refresh token");
  refreshTokens.delete(b.refreshToken);
  send(res, 200, { data: issue(USERS.find((u) => u.id === id)) });
});

route("GET", "/me", (req, res) => { const u = auth(req, res); if (u) send(res, 200, { data: publicUser(u) }); });

route("GET", "/users", (req, res) => {
  const u = auth(req, res); if (!u) return;
  if (u.role !== "admin") return forbid(res, "Admins only");
  send(res, 200, { data: USERS.map(publicUser) });
});
route("GET", "/users/:id", (req, res, p) => {
  const u = auth(req, res); if (!u) return;
  if (u.role !== "admin" && String(u.id) !== p.id) return forbid(res, "You can only view your own profile");
  const t = USERS.find((x) => String(x.id) === p.id);
  t ? send(res, 200, { data: publicUser(t) }) : err(res, 404, "not_found", "No such user");
});

route("GET", "/orders", (req, res) => {
  const u = auth(req, res); if (!u) return;
  send(res, 200, { data: u.role === "admin" ? ORDERS : ORDERS.filter((o) => o.userId === u.id) });
});
route("POST", "/orders", async (req, res) => {
  const u = auth(req, res); if (!u) return;
  const b = await readBody(req);
  if (!b || !b.item) return err(res, 422, "validation_error", "Field 'item' is required");
  const o = { id: nextOrder++, userId: u.id, item: String(b.item), total: Number(b.total ?? 10) };
  ORDERS.push(o);
  send(res, 201, { data: o }, { Location: `/orders/${o.id}` });
});
route("GET", "/orders/:id", (req, res, p) => {
  const u = auth(req, res); if (!u) return;
  const o = ORDERS.find((x) => String(x.id) === p.id);
  if (!o) return err(res, 404, "not_found", "No such order");
  if (u.role !== "admin" && o.userId !== u.id) return forbid(res, "Not your order");
  send(res, 200, { data: o });
});
route("DELETE", "/orders/:id", (req, res, p) => {
  const u = auth(req, res); if (!u) return;
  const o = ORDERS.find((x) => String(x.id) === p.id);
  if (!o) return err(res, 404, "not_found", "No such order");
  if (u.role !== "admin" && o.userId !== u.id) return forbid(res, "Not your order");
  ORDERS = ORDERS.filter((x) => x !== o);
  send(res, 204);
});
// Deliberately vulnerable: authenticates but never checks ownership (IDOR target for testing).
route("GET", "/legacy/orders/:id", (req, res, p) => {
  const u = auth(req, res); if (!u) return;
  const o = ORDERS.find((x) => String(x.id) === p.id);
  o ? send(res, 200, { data: o }) : err(res, 404, "not_found", "No such order");
});
route("GET", "/admin/stats", (req, res) => {
  const u = auth(req, res); if (!u) return;
  if (u.role !== "admin") return forbid(res, "Admins only");
  send(res, 200, { data: { users: USERS.length, orders: ORDERS.length, revenue: ORDERS.reduce((a, o) => a + o.total, 0) } });
});
route("POST", "/reset", (req, res) => {
  ORDERS = ORDERS.filter((o) => o.id < 400); nextOrder = 400; refreshTokens.clear();
  send(res, 200, { ok: true });
});

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  console.log(new Date().toISOString(), req.method, url.pathname);
  if (req.method === "OPTIONS") return send(res, 204);
  let pathMatched = false;
  for (const r of routes) {
    const m = r.re.exec(url.pathname);
    if (!m) continue;
    pathMatched = true;
    if (r.method !== req.method) continue;
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    try { return await r.fn(req, res, params, url); } catch (e) { return err(res, 500, "internal", e.message); }
  }
  pathMatched ? err(res, 405, "method_not_allowed", `${req.method} not allowed`) : err(res, 404, "not_found", `No route ${url.pathname}`);
}).listen(PORT, () => console.log(`mock-api on http://localhost:${PORT}  (spec: /openapi.json)`));
