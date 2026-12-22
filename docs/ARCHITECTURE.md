# How SweepCheck fits together

A map for a new contributor: which file does what, how a check flows, and the
rules that keep it honest. For the public contract of `check()`, see
[API.md](../API.md). For the threat itself, see [THREAT_7702.md](THREAT_7702.md).

## One engine, five front doors

Everything that touches a blockchain goes through **`api.js`**. It has no
dependencies and no build step, and it runs unchanged in browsers and Node.
Every surface below is a thin wrapper around it.

| Surface | File | Runs where |
|---|---|---|
| Web checker | `index.html` (+ `report-generator.js`) | GitHub Pages, in the visitor's browser |
| Browser extension | `extension/` (popup runs `extension/api.js`) | The user's browser |
| CLI | `bin/sweepcheck` | The user's machine (exit 0 clean, 1 danger, 2 bad input or error) |
| MCP server, stdio | `bin/sweepcheck-mcp` → `mcp/core.js` | The user's machine, launched by an MCP client |
| Hosted HTTP | `api/check.js`, `api/mcp.js` → `mcp/core.js` | Vercel serverless functions (`vercel.json`) |

`mcp/core.js` holds the two MCP tools (`check_wallet`, `get_registry`) once,
so the stdio and hosted MCP servers cannot drift apart.

## What a check does

1. **Load the registry feed.** `loadRegistry()` fetches
   `registry/sweepers.json` (relative path first, then the GitHub Pages copy,
   5-second limit each) and merges it over the hardcoded lists in `api.js`.
   If both fail, the hardcoded lists are used. A failed feed is a fallback,
   never an error.
2. **Per chain** (`CHAINS` in `api.js`), `checkWallet()` reads the wallet's
   code, balance and transaction count over public JSON-RPC. A
   `0xef0100…` code designator means an EIP-7702 delegation; the delegate's
   bytecode is checked for the sweeper fingerprint and its storage slot 0 for
   a forwarding address.
3. **Optional layers**, each off unless asked for:
   - `token` / `spenders`: one ERC-20's blacklist and approval state,
     including Permit2 (`checkToken()`).
   - `permit2Logs`: full-history Permit2 event scan to find approvals to
     unknown spenders, each confirmed by a live `allowance()` read
     (`scanPermit2()`).
   - `forensics`: recent transaction and token-transfer timeline from the
     chain's explorer API, with correlated findings (`scanForensics()`).
4. **Result.** One object per chain. A chain that failed carries an `error`
   string and `null` verdict fields; it never fails the whole check.

## Failure handling

- **RPC failover.** Each chain lists one or more public RPC URLs. `rpc()`
  tries them in order. Every request has its own time limit
  (`TIMEOUTS.rpcMs`, 10 s), so a node that hangs is skipped just like one
  that refuses the connection. When all fail, the chain reports
  `All RPC endpoints failed: …`.
- **Explorer APIs.** Each request has a time limit (`TIMEOUTS.explorerMs`,
  15 s). A 429 gets one retry after 1.5 s. A still-failing explorer makes the
  Permit2 scan fall through to raw `eth_getLogs`; for forensics it is
  reported as an `error`, not as "nothing found".
- **Overall caps.** The CLI and stdio MCP stop a check after 120 s by
  default. The hosted MCP endpoint stops it after 50 s; the hosted check API
  relies on Vercel's 60 s function limit (`vercel.json`).
- **Rate limits** on the hosted endpoints are a best-effort in-memory map per
  serverless instance, documented as such in API.md.

## Rules that must not break

- **Read-only.** No wallet connection, no signing, no key or seed input, no
  transactions. Every network call is a public read.
- **`api.js` and `extension/api.js` are byte-identical.** The extension
  vendors the engine. After editing `api.js`, copy it over; CI runs `cmp`.
- **Evidence tiers only go up with evidence.** Registry entries follow
  [registry/PROCESS.md](../registry/PROCESS.md). `tools/triage.py` only
  proposes entries at the lowest fitting tier.
- **Unknown is not safe.** A failed read is reported as unverified or as an
  error, never as "revoked" or "clean".
- **Versions agree.** `package.json` and `server.json` carry the same version
  and name; CI checks this.

## Tests

All tests run offline against small fake local servers, with no network and
no dependencies. `npm test` runs every one of them; CI runs them on each
supported Node version.

| Test | Proves |
|---|---|
| `test/smoke.js` | Registry integrity, feed merge, fingerprint wiring |
| `test/permit2.js` | Unknown-spender discovery on both log paths; failed reads stay unverified |
| `test/forensics.js` | Timeline, approval-then-use correlation, 429 retry, unavailable chains |
| `test/verdict.js` | CLI danger path end to end: sweeper found, exit 1 |
| `test/failover.js` | A hung RPC is skipped after its time limit; hung-only chain reports the timeout |
| `test/mcp.js` | Both MCP transports, including the full danger path |

CodeQL (`.github/workflows/codeql.yml`) scans the JavaScript, the Python
tool and the workflows. Dependabot keeps the CI actions current; there are no
runtime packages to update.

## Other folders

- `registry/`: the public sweeper feed and the process for changing it.
- `templates/`: report and escalation drafts for victims.
- `tools/`: maintainer tooling, not shipped (see `tools/README.md`).
- `docs/`: threat write-up, triage integration, and this file.
