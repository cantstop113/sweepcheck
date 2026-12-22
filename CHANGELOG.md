# Changelog

Dated changes to `registry/sweepers.json` (and the feed's schema). Newest first. The feed's `updated` field matches the newest entry here.

## 2026-12-22

- **Resilience:** every RPC request now has its own time limit (10 s) and every explorer request one too (15 s). Before, a public node that accepted the connection and never answered held the whole check until the overall cap, and the next node in the chain's list was never tried; now it fails over like a dead node, and a chain whose nodes all hang reports `timed out after …ms`. Limits are exposed as `SweepCheckAPI.TIMEOUTS`. Both `api.js` copies byte-identical; `test/failover.js` (hung node → healthy node, hung-only → honest timeout) added to CI.
- **CI / tooling:** `npm test` now runs all six tests (it ran two). CI runs on Node 22 and 24 with a read-only token, a 10-minute cap and cancel-on-new-push. `engines` raised from `>=18` to `>=22` (Node 18 and 20 no longer get security updates). CodeQL scanning (JavaScript, Python, workflows) and Dependabot for GitHub Actions added.
- Docs: `docs/ARCHITECTURE.md` (module map, check flow, failure handling, invariants); API.md error handling covers the time limits.
- No registry feed entries changed.

## 2026-12-10

- **Reconciliation**: collector `0x4687239e…` given its required `fedBy` → `0xb038def0…`, and delegate `0xb038def0…` given the matching `forwardsTo` → `0x4687239e…`. Both read from the 2026-11-28 NLC frozen-wallet scan: the sole wallet delegated to `0xb038def0…` returns `0x4687239e…` from a live `destination()` read, and the collector/delegate counts reconcile exactly (106→`0x02b1c6ca…`, 7→`0x091a3014…`, 1→`0x4687239e…`). Fixes the `fedBy` smoke failure.

## 2026-12-04

- **MCP Registry packaging:** MCP logic moved to `mcp/core.js`, shared by the stdio server (`bin/sweepcheck-mcp`, also `sweepcheck mcp`) and a new hosted **Streamable HTTP** endpoint, `api/mcp.js` → `https://sweepcheck-lime.vercel.app/api/mcp` (stateless, JSON responses, CORS open, 20 wallet checks/min/IP best effort, 50s per-check cap under Vercel's 60s). Tools now carry `readOnlyHint` annotations and titles; `initialize` negotiates protocol versions 2025-11-25 back to 2024-11-05 and sends server instructions; unknown chain names are a tool error instead of a silent skip. `package.json` is publishable (`mcpName: io.github.cantstop113/sweepcheck`, `files` allowlist); `server.json` added and validated against the registry's 2025-12-11 schema. `test/mcp.js` (both stdio entry points + HTTP + full danger path on a fake RPC) wired into CI. Publishing steps: [PUBLISHING.md](PUBLISHING.md). No registry feed entries changed.
- **Fix:** `extension/api.js` re-synced with `api.js` — the 2026-11-28 destination()-only sweeper detection had not reached the browser extension, and CI's byte-identical check was red.

## 2026-11-17

- **Forensics engine (investigation layer):** `check(..., { forensics: true })` + `--forensics` (CLI) + `forensics` (MCP arg, hosted body) rebuild a read-only forensic timeline per chain from the explorer's account-history API (`txlist` + `tokentx`, newest 200 of each): classified ordered timeline (`transfer` / `token-transfer` / `approval` / `contract-call` / `contract-creation` / `self`, direction, reverted flag, registry labels) plus three correlations that each name their transaction hashes — **approval later used** (danger for known-bad spenders, info for known routers, warn for unrecognized), **outflow to a known-bad address** (danger when value moved, warn for a zero-value interaction), and **reverted approval attempt** (info, explicitly "did not take effect"). Chains without a keyless account-history API (bsc, linea) report `available: false` honestly — detection checks still run; a rate-limited/blocked request is an honest `error` with a partial verdict. Zero deps, both `api.js` copies byte-identical; `test/forensics.js` e2e (forced 429 retry, danger → exit 1, unavailable → exit 0) wired into CI.
- Docs: API.md (forensics param/fields/hosted row), README (flag + checks table).

## 2026-11-16

- **Phase 2 — interfaces:** CLI (`bin/sweepcheck`; exit codes 0/1/2; `--chains/--token/--spenders/--json/--timeout`), MCP server (`bin/sweepcheck-mcp`; stdio newline-delimited JSON-RPC; tools `check_wallet` + `get_registry`), zero-dependency `package.json` — still no build step.
- **Hosted POST API:** `https://sweepcheck-lime.vercel.app/api/check` deployed (Vercel serverless, `api/check.js`, CORS `*`, 20 checks/min/IP best effort, 60s max duration) — production public, previews behind Vercel Authentication.
- **Tests:** `test/verdict.js` — end-to-end danger-path proof with a fake local RPC (zero network): wallet delegated to the known Base sweeper → CLI reports `SWEEPER ATTACHED`, exits 1. MCP fixes: pending-request drain on stdin close, `tools/call` response nesting.
- **Permit2 event-log indexer (discovery layer):** `check(..., { permit2Logs: true })` + `--permit2` (CLI) + `permit2Logs` (MCP arg, hosted body) scan Permit2's `Approval`/`Permit` events wallet-filtered across full history — finds approvals to spenders no list has ever seen, then confirms each with a live `allowance()` read (revoked/expired never reports as live). Log source per chain: full-history logs API first (keyless Blockscout-compatible, 6 of 8 chains), raw `eth_getLogs` fallback (deploy-block binary search + adaptive chunks); `logsVia` recorded in results, honest `error` + partial notes when a chain refuses. Zero deps, both `api.js` copies byte-identical; `test/permit2.js` proves unknown-spender discovery on both paths offline (added to CI).
- **Permit2 indexer hardening (post-ship review):** `unverified` allowance state — a failed live read can no longer masquerade as `revoked-or-reset` (zero is only claimed when a read actually confirmed it; unverified approvals carry `null` amounts + a `warn` finding telling the user to re-run); explorer pagination by automatic block-range splitting when the logs API's 1000-entry cap is hit (`page`/`offset` verified ignored on Blockscout's legacy endpoint); CLI surfaces `truncatedNote` as a counted warning. Tests extended: forced 429 retry, 1000-cap split (recovers all 1500 range-scoped events through the halves), failed-read classification.
- Docs: API.md (four-surface contract + hosted endpoint), README (interface list), INTEGRATION.md (hosted endpoint live).

## 2026-11-15

- **Schema**: `sweepcheck-registry-2` goes live — delegates carry `kind`/`label`, top-level `pattern` renamed `fingerprintNotes`.
- **Coverage**: 8 chains proven by real transactions — `ethereum`, `bsc`, `base`, `optimism`, `arbitrum`, `polygon`, `linea`, `scroll`. Avalanche dropped (EIP-7702 still Proposed there, ACP-209); blast dropped (public RPCs dead); polygon-rpc.com swapped for publicnode + drpc.
- **Reconciliation**: `forwardsTo` added to the three forwarder delegates; Base collector `0x70a3df69…` added as `reverify-pending` with provenance; chain vocabulary `bnb` → `bsc` everywhere; Base delegate note reworded to method-only provenance (no case references).
- **Verification**: second Base entry `0x57678b37…` probed live — ordinary contract bytecode, no delegation, no fingerprint selectors → kept `reverify-pending` with reasoning recorded.
- **Intel**: relay selector `0xa516a5bf` identified as `execute(address[],uint256[],bytes[])` (batch executor) via the openchain.xyz directory.
- **Tooling**: single-source loader (feed → hardcoded fallback → offline), guide source added (`INTEGRATION.md`), entry process documented (`registry/PROCESS.md`), CI + smoke tests added.

## 2026-11-03

- Base delegate `0x7c802f06…` identified from live bytecode; forwarding destination `0x70a3df69…` recorded from storage slot 0.

## 2026-11-02

- Collectors re-checked (balances, activity windows); execution relay `0x8228e0ea…` verified.

## 2026-11-01

- `collectors` and `executionRelays` sections introduced to the feed.

## 2026-10-18

- First entries: Optimism and BNB Chain forwarder sweepers checked live.
