// SweepCheck MCP core — the tool definitions and JSON-RPC handling shared by
// both transports:
//   bin/sweepcheck-mcp  stdio (newline-delimited JSON-RPC)
//   api/mcp.js          Streamable HTTP on Vercel (stateless, JSON responses)
//
// Read-only by construction: every tool call is a public-RPC or public-feed
// read through api.js. No keys, no signing, no transfers.
"use strict";
const api = require("../api.js");
const pkg = require("../package.json");

// Newest first. A client asking for one of these gets it echoed back;
// anything else gets the newest.
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

const TOOLS = [
  {
    name: "check_wallet",
    title: "Check a wallet for EIP-7702 sweepers",
    description:
      "Read-only check of one wallet across EVM chains: EIP-7702 delegation status, sweeper fingerprint/label, forwarding destination, native balance and tx count per chain, and optionally one token's blacklist/approval state including the Permit2 layer. Uses only public RPCs; it never asks for keys, never signs, and never moves funds. sweeperFound: true means assume the key is compromised. Evidence tiers come from SweepCheck's registry feed.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "0x wallet address (40 hex characters)" },
        chains: {
          type: "array",
          items: { type: "string", enum: Object.keys(api.CHAINS) },
          description: "chains to check (default: all supported chains)",
        },
        token: {
          type: "string",
          description: "optional ERC-20 token address to also check (blacklist + approvals, incl. Permit2 layer) on the first chain",
        },
        permit2Logs: {
          type: "boolean",
          description: "set true to also scan Permit2's event logs per chain — discovers live approvals to spenders SweepCheck has never seen (slower: a few extra RPC calls per chain)",
        },
        forensics: {
          type: "boolean",
          description: "set true to also rebuild a read-only forensic timeline per chain from explorer history: recent transactions + token transfers, approval-then-used correlations, outflows to known-bad addresses (two extra explorer requests per chain)",
        },
      },
      required: ["address"],
      additionalProperties: false,
    },
  },
  {
    name: "get_registry",
    title: "Get the SweepCheck sweeper registry",
    description:
      "Fetch SweepCheck's sweeper registry feed: known EIP-7702 delegate addresses (kind sweeper/suspicious/safe), spender classifications (attacker/router/safe), collector wallets, execution relays, and bytecode fingerprint selectors. Every entry carries an evidence tier — known, checked-live, pattern-match, or reverify-pending. reverify-pending is advisory only: never use it to block or to warn on kind:safe entries.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        section: {
          type: "string",
          enum: ["all", "delegates", "spenders", "collectors", "executionRelays", "fingerprint", "fingerprintNotes"],
          description: "part of the feed to return (default: all)",
        },
      },
      additionalProperties: false,
    },
  },
];

function text(body) {
  return { content: [{ type: "text", text: body }] };
}
function toolError(message) {
  const e = new Error(message);
  e.isToolError = true;
  return e;
}
async function withTimeout(p, sec) {
  let t;
  try {
    return await Promise.race([
      p,
      new Promise((_, rej) => { t = setTimeout(() => rej(new Error("check timed out after " + sec + "s")), sec * 1000); }),
    ]);
  } finally { clearTimeout(t); }
}

// opts.timeoutSec: wall-clock cap for check_wallet (stdio 120s; HTTP stays
// under the host's function limit). opts.maxChains caps fan-out on HTTP.
async function callTool(name, args, opts) {
  opts = opts || {};
  if (name === "check_wallet") {
    if (!args || !api.isAddr(args.address)) throw toolError("address must be 0x followed by 40 hex characters");
    if (args.chains !== undefined && (!Array.isArray(args.chains) || !args.chains.length)) throw toolError("chains must be a non-empty array of chain names");
    if (args.chains !== undefined) {
      const bad = args.chains.filter((c) => !Object.prototype.hasOwnProperty.call(api.CHAINS, c));
      if (bad.length) throw toolError("unknown chain(s): " + bad.join(", ") + " (valid: " + Object.keys(api.CHAINS).join(", ") + ")");
    }
    if (args.token !== undefined && !api.isAddr(args.token)) throw toolError("token must be a 0x address");
    const chains = args.chains && opts.maxChains ? args.chains.slice(0, opts.maxChains) : args.chains;
    const reg = await api.loadRegistry();
    const result = await withTimeout(
      api.check(args.address, { chains, token: args.token, permit2Logs: args.permit2Logs === true, forensics: args.forensics === true }),
      opts.timeoutSec || 120
    );
    return text(JSON.stringify({
      ok: true,
      registry: reg ? { source: "live", schema: reg.schema, updated: reg.updated } : { source: "offline-fallback" },
      result,
    }, null, 2));
  }
  if (name === "get_registry") {
    let reg = await api.loadRegistry();
    let source = "live feed";
    if (!reg) {
      try { reg = require("../registry/sweepers.json"); source = "local file (feed unreachable)"; }
      catch (e) { throw toolError("registry feed unreachable and no local registry/sweepers.json present"); }
    }
    const section = (args && args.section) || "all";
    const body = section === "all" ? reg : reg[section];
    if (body === undefined) throw toolError("unknown section: " + section + " (valid: all, " + Object.keys(reg).join(", ") + ")");
    return text(JSON.stringify({ ok: true, source, schema: reg.schema, updated: reg.updated, section, data: body }, null, 2));
  }
  throw toolError("unknown tool: " + name);
}

function ok(id, result) { return { jsonrpc: "2.0", id, result }; }
function fail(id, code, message) { return { jsonrpc: "2.0", id, error: { code, message } }; }

// Handle one parsed JSON-RPC message. Resolves to the response object, or
// null for notifications and anything else that gets no reply.
async function handleMessage(m, opts) {
  if (!m || typeof m !== "object" || Array.isArray(m)) return fail(null, -32600, "Invalid Request");
  const id = m.id;
  const isReq = id !== undefined && id !== null;
  const method = m.method;
  if (!method) return isReq ? fail(id, -32600, "Invalid Request: missing method") : null; // a client's response to us: ignore
  try {
    switch (method) {
      case "initialize": {
        if (!isReq) return null;
        const asked = m.params && m.params.protocolVersion;
        return ok(id, {
          protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "sweepcheck", title: "SweepCheck", version: pkg.version },
          instructions:
            "SweepCheck is read-only wallet forensics for EIP-7702 sweeper attacks. It never asks for seed phrases or private keys, never signs, and never moves funds. If check_wallet reports sweeperFound: true, treat the wallet's key as compromised and do not send funds to it.",
        });
      }
      case "ping":
        return isReq ? ok(id, {}) : null;
      case "tools/list":
        return isReq ? ok(id, { tools: TOOLS }) : null;
      case "tools/call": {
        if (!isReq) return null;
        try {
          // callTool resolves to the full MCP result ({ content: [...] }) —
          // send it as-is, not wrapped again.
          return ok(id, await callTool(m.params && m.params.name, (m.params && m.params.arguments) || {}, opts));
        } catch (e) {
          return ok(id, { content: [{ type: "text", text: String((e && e.message) || e) }], isError: true });
        }
      }
      default:
        if (method.startsWith("notifications/")) return null;
        return isReq ? fail(id, -32601, "Method not found: " + method) : null;
    }
  } catch (e) {
    return isReq ? fail(id, -32603, "Internal error: " + String((e && e.message) || e)) : null;
  }
}

module.exports = { TOOLS, SUPPORTED_PROTOCOLS, callTool, handleMessage, fail };
