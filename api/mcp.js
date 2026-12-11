// Hosted MCP endpoint — Streamable HTTP transport (Vercel serverless, zero
// dependencies). Stateless: no sessions, no server-to-client stream.
//
// POST /api/mcp   one JSON-RPC message (or an array of them)
//   -> 200 application/json  the response(s)
//   -> 202 (empty)           when the POST held only notifications/responses
//   -> 400 / 413 / 429       bad body, too large, rate-limited
// GET  /api/mcp   -> 405 (this server opens no SSE stream; allowed by spec)
// OPTIONS         -> 204 CORS preflight
//
// Same tools as the stdio server (mcp/core.js): check_wallet, get_registry.
// Read-only: public RPC / public feed reads only. No keys, no signing, no
// transfers. Rate limit is a best-effort per-instance map, like api/check.js.
"use strict";
const core = require("../mcp/core.js");

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, GET, OPTIONS",
  "access-control-allow-headers": "content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id",
  "access-control-expose-headers": "mcp-protocol-version",
};
const WINDOW_MS = 60 * 1000;
const MAX_CHECKS_PER_WINDOW = 20; // only check_wallet calls count
const MAX_BODY = 16 * 1024;
const MAX_BATCH = 10;
const hits = new Map();

function ipOf(req) {
  const fwd = req.headers && req.headers["x-forwarded-for"];
  if (fwd) return String(fwd).split(",")[0].trim();
  return (req.socket && req.socket.remoteAddress) || "unknown";
}
function rateLimited(ip, cost) {
  if (!cost) return false;
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  if (arr.length + cost > MAX_CHECKS_PER_WINDOW) { hits.set(ip, arr); return true; }
  for (let i = 0; i < cost; i++) arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 10000) hits.clear(); // best-effort bound on the map itself
  return false;
}

function readBody(req) {
  if (req.body !== undefined && req.body !== null && typeof req.body === "object") {
    return Promise.resolve(req.body); // host parsed the JSON already
  }
  if (typeof req.body === "string") {
    return new Promise((resolve, reject) => {
      if (req.body.length > MAX_BODY) { reject(Object.assign(new Error("body too large"), { status: 413 })); return; }
      try { resolve(JSON.parse(req.body)); } catch (e) { reject(Object.assign(new Error("Parse error"), { rpc: -32700 })); }
    });
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error("body too large"), { status: 413 })); if (req.destroy) req.destroy(); }
      else chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) { reject(Object.assign(new Error("empty body"), { rpc: -32700 })); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch (e) { reject(Object.assign(new Error("Parse error"), { rpc: -32700 })); }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(obj));
}

async function handler(req, res) {
  for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
  if (req.method === "OPTIONS") { res.statusCode = 204; res.end(); return; }
  if (req.method !== "POST") {
    res.setHeader("allow", "POST, OPTIONS");
    sendJson(res, 405, core.fail(null, -32000, "Method not allowed: this MCP endpoint is stateless and accepts POST only"));
    return;
  }

  let body;
  try { body = await readBody(req); }
  catch (e) {
    if (e.status === 413) sendJson(res, 413, core.fail(null, -32600, "Request body too large"));
    else sendJson(res, 400, core.fail(null, e.rpc || -32700, e.message || "Parse error"));
    return;
  }

  const batch = Array.isArray(body);
  const msgs = batch ? body : [body];
  if (!msgs.length || msgs.length > MAX_BATCH) {
    sendJson(res, 400, core.fail(null, -32600, "Invalid Request: send 1 to " + MAX_BATCH + " messages"));
    return;
  }

  const checks = msgs.filter((m) => m && m.method === "tools/call" && m.params && m.params.name === "check_wallet").length;
  if (rateLimited(ipOf(req), checks)) {
    sendJson(res, 429, core.fail(null, -32000, "Rate limit: " + MAX_CHECKS_PER_WINDOW + " wallet checks per minute per IP (best effort)"));
    return;
  }

  // Stay under the function's 60s limit; cap fan-out so a check can finish.
  const outs = await Promise.all(msgs.map((m) => core.handleMessage(m, { timeoutSec: 50, maxChains: 8 })));
  const replies = outs.filter(Boolean);
  if (!replies.length) { res.statusCode = 202; res.end(); return; }
  const init = msgs.find((m) => m && m.method === "initialize");
  if (init) {
    const r = replies.find((x) => x.id === init.id && x.result);
    if (r) res.setHeader("mcp-protocol-version", r.result.protocolVersion);
  }
  sendJson(res, 200, batch ? replies : replies[0]);
}

module.exports = handler;
