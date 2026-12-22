#!/usr/bin/env node
// RPC failover test — zero network, zero dependencies.
// The first RPC in the list accepts connections and never answers (a "hung"
// public endpoint). With a per-request time limit, check() must give up on it
// and get the full danger-path answer from the second RPC. With only the hung
// endpoint, check() must come back with an honest "timed out" error for that
// chain instead of hanging.
//
// Run: node test/failover.js
"use strict";
const http = require("http");
const path = require("path");

const api = require(path.join(__dirname, "..", "api.js"));

const VICTIM = "0x1111111111111111111111111111111111111111";
const DELEGATE = "0x7c802f062c67058d0dd40b041204b960e8bde26a";
const COLLECTOR = "0x70a3df699512f39c682f94fad498454c90b8c219";

// Accepts the request, never responds.
const hung = http.createServer(() => { /* silence */ });

// Same fake chain as test/verdict.js: wallet delegated to a known Base sweeper.
const good = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    let m = {};
    try { m = JSON.parse(body); } catch (e) { /* answered as 0x below */ }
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

const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));

// If the time limit is broken, the hung endpoint would stall forever.
const guard = setTimeout(() => {
  console.log("failover test: FAIL (still waiting after 60s — per-request time limit not applied)");
  process.exit(1);
}, 60000);

(async () => {
  const hungPort = await listen(hung);
  const goodPort = await listen(good);
  const hungUrl = "http://127.0.0.1:" + hungPort;
  const goodUrl = "http://127.0.0.1:" + goodPort;
  api.TIMEOUTS.rpcMs = 300;
  const fails = [];

  // 1. hung first, healthy second → full answer from the second.
  api.CHAINS.base.rpcs = [hungUrl, goodUrl];
  const t0 = Date.now();
  const r1 = await api.check(VICTIM, { chains: ["base"] });
  const c1 = r1.chains.base;
  const ms1 = Date.now() - t0;
  if (c1.error) fails.push("failover case returned an error: " + c1.error);
  if (c1.sweeperFound !== true) fails.push("failover case did not report the sweeper");
  if (String(c1.forwardsTo || "").toLowerCase() !== COLLECTOR) fails.push("failover case lost the forwarding destination");
  console.log("hung → healthy: sweeperFound=" + c1.sweeperFound + " forwardsTo=" + c1.forwardsTo + " (" + ms1 + "ms)");

  // 2. only the hung endpoint → honest timeout error, no hang.
  api.CHAINS.base.rpcs = [hungUrl];
  const r2 = await api.check(VICTIM, { chains: ["base"] });
  const c2 = r2.chains.base;
  if (!c2.error || !/timed out after 300ms/.test(c2.error)) fails.push("hung-only case should name the timeout, got: " + c2.error);
  if (c2.sweeperFound !== null) fails.push("hung-only case must not claim a verdict");
  console.log("hung only: error=" + c2.error);

  clearTimeout(guard);
  hung.closeAllConnections && hung.closeAllConnections();
  hung.close(); good.close();
  if (fails.length) {
    fails.forEach((f) => console.log("  - " + f));
    console.log("\nfailover test: FAIL");
    process.exit(1);
  }
  console.log("\nfailover test: PASS (hung RPC skipped after its time limit; hung-only chain reports the timeout)");
  process.exit(0);
})().catch((e) => { console.log("failover test: FAIL (" + (e && e.stack || e) + ")"); process.exit(1); });
