#!/usr/bin/env node
// MCP transport test — zero network, zero dependencies.
// 1. stdio: both `bin/sweepcheck-mcp` and `bin/sweepcheck mcp` answer
//    initialize / tools/list / bad-input tool calls / unknown methods.
// 2. HTTP (api/mcp.js, the hosted endpoint): CORS preflight, GET 405,
//    notification 202, parse error 400, batch, protocol-version header, and
//    a full check_wallet danger path against a fake local RPC (same fixture
//    as test/verdict.js): wallet delegated to the known Base sweeper →
//    sweeperFound true with the forwarding destination.
//
// Run: node test/mcp.js
"use strict";
const http = require("http");
const path = require("path");
const { spawn } = require("child_process");

const root = path.join(__dirname, "..");
let failures = 0;
const ok = (cond, msg) => {
  if (cond) console.log("ok   " + msg);
  else { failures++; console.error("FAIL " + msg); }
};

const VICTIM = "0x1111111111111111111111111111111111111111";
const DELEGATE = "0x7c802f062c67058d0dd40b041204b960e8bde26a";
const COLLECTOR = "0x70a3df699512f39c682f94fad498454c90b8c219";

// ---------- stdio ----------
function stdioSession(args, messages) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const killer = setTimeout(() => child.kill(), 15000);
    child.on("close", () => {
      clearTimeout(killer);
      const lines = out.split("\n").filter(Boolean);
      let parsed = [];
      let clean = true;
      for (const l of lines) { try { parsed.push(JSON.parse(l)); } catch (e) { clean = false; } }
      resolve({ msgs: parsed, clean, err });
    });
    child.stdin.end(messages.map((m) => (typeof m === "string" ? m : JSON.stringify(m))).join("\n") + "\n");
  });
}

async function testStdio(label, args) {
  const { msgs, clean } = await stdioSession(args, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "check_wallet", arguments: { address: "nope" } } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "check_wallet", arguments: { address: VICTIM, chains: ["mars"] } } },
    { jsonrpc: "2.0", id: 5, method: "no/such" },
    "{not json",
  ]);
  const byId = (id) => msgs.find((m) => m.id === id);
  ok(clean, label + ": stdout is pure JSON-RPC");
  const init = byId(1);
  ok(init && init.result && init.result.protocolVersion === "2025-06-18", label + ": initialize echoes a supported protocol version");
  ok(init && init.result && init.result.serverInfo && init.result.serverInfo.name === "sweepcheck", label + ": serverInfo.name is sweepcheck");
  const list = byId(2);
  const names = list && list.result ? list.result.tools.map((t) => t.name).sort().join(",") : "";
  ok(names === "check_wallet,get_registry", label + ": tools/list → check_wallet, get_registry");
  ok(list && list.result.tools.every((t) => t.annotations && t.annotations.readOnlyHint === true), label + ": every tool is annotated readOnlyHint");
  const bad = byId(3);
  ok(bad && bad.result && bad.result.isError === true && /40 hex/.test(bad.result.content[0].text), label + ": bad address → tool error, not a crash");
  const badChain = byId(4);
  ok(badChain && badChain.result && badChain.result.isError === true && /unknown chain/.test(badChain.result.content[0].text), label + ": unknown chain → tool error");
  const nf = byId(5);
  ok(nf && nf.error && nf.error.code === -32601, label + ": unknown method → -32601");
  ok(msgs.some((m) => m.id === null && m.error && m.error.code === -32700), label + ": malformed line → -32700");
  ok(msgs.filter((m) => m.id === undefined).length === 0, label + ": notifications get no reply");
}

// ---------- HTTP ----------
function fakeRpc() {
  return http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let m = {};
      try { m = JSON.parse(body); } catch (e) { /* answered as 0x */ }
      const p = Array.isArray(m.params) ? m.params : [];
      let out = "0x";
      if (m.method === "eth_getCode") {
        const addr = String(p[0] || "").toLowerCase();
        if (addr === VICTIM) out = "0xef0100" + DELEGATE.slice(2);
        else if (addr === DELEGATE) out = "0x60806040c4d66de85260206000f3b269681d00";
      } else if (m.method === "eth_getStorageAt") {
        out = "0x" + "0".repeat(24) + COLLECTOR.slice(2);
      } else if (m.method === "eth_getBalance") {
        out = "0x3635c9adc5dea00000";
      } else if (m.method === "eth_getTransactionCount") {
        out = "0x1";
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id === undefined ? 1 : m.id, result: out }));
    });
  });
}

const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));

async function testHttp() {
  const rpc = fakeRpc();
  const rpcPort = await listen(rpc);
  const api = require("../api.js");
  api.CHAINS.base.rpcs = ["http://127.0.0.1:" + rpcPort];
  const handler = require("../api/mcp.js");
  const srv = http.createServer((req, res) => { handler(req, res).catch((e) => { res.statusCode = 500; res.end(String(e)); }); });
  const port = await listen(srv);
  const url = "http://127.0.0.1:" + port + "/api/mcp";
  const post = (body, raw) => fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: raw ? body : JSON.stringify(body),
  });

  try {
    const pre = await fetch(url, { method: "OPTIONS" });
    ok(pre.status === 204 && pre.headers.get("access-control-allow-origin") === "*", "http: OPTIONS → 204 with CORS");
    ok(/mcp-protocol-version/.test(pre.headers.get("access-control-allow-headers") || ""), "http: CORS allows mcp-protocol-version header");

    const get = await fetch(url);
    ok(get.status === 405, "http: GET → 405 (no SSE stream)");

    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    const initBody = await init.json();
    ok(init.status === 200 && initBody.result && initBody.result.protocolVersion === "2025-11-25", "http: initialize → 200, protocol 2025-11-25");
    ok(init.headers.get("mcp-protocol-version") === "2025-11-25", "http: mcp-protocol-version response header set");
    ok(!init.headers.get("mcp-session-id"), "http: stateless (no session id issued)");

    const old = await post({ jsonrpc: "2.0", id: 9, method: "initialize", params: { protocolVersion: "1999-01-01" } });
    const oldBody = await old.json();
    ok(oldBody.result && oldBody.result.protocolVersion === "2025-11-25", "http: unsupported protocol request → newest supported");

    const note = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    ok(note.status === 202 && (await note.text()) === "", "http: notification → 202, empty body");

    const parse = await post("{nope", true);
    const parseBody = await parse.json();
    ok(parse.status === 400 && parseBody.error && parseBody.error.code === -32700, "http: malformed JSON → 400 / -32700");

    const batch = await post([
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 3, method: "ping" },
    ]);
    const batchBody = await batch.json();
    ok(Array.isArray(batchBody) && batchBody.length === 2 && batchBody.some((r) => r.id === 3), "http: batch → array of replies, notification skipped");

    const check = await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "check_wallet", arguments: { address: VICTIM, chains: ["base"] } } });
    const checkBody = await check.json();
    let payload = null;
    try { payload = JSON.parse(checkBody.result.content[0].text); } catch (e) { /* asserted below */ }
    const base = payload && payload.result && payload.result.chains && payload.result.chains.base;
    ok(check.status === 200 && checkBody.result && !checkBody.result.isError, "http: check_wallet → 200, no tool error");
    ok(base && base.sweeperFound === true, "http: check_wallet reports sweeperFound on the delegated wallet");
    ok(base && base.sweeperAddress === DELEGATE, "http: check_wallet names the sweeper delegate");
    ok(base && String(base.forwardsTo || "").toLowerCase() === COLLECTOR, "http: check_wallet reports the forwarding destination");
  } finally {
    srv.close();
    rpc.close();
  }
}

(async () => {
  await testStdio("stdio sweepcheck-mcp", [path.join(root, "bin", "sweepcheck-mcp")]);
  await testStdio("stdio `sweepcheck mcp`", [path.join(root, "bin", "sweepcheck"), "mcp"]);
  await testHttp();
  console.log(failures ? "\nmcp test: FAIL (" + failures + ")" : "\nmcp test: PASS");
  process.exit(failures ? 1 : 0);
})();
